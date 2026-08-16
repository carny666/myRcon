const express = require('express');
const WebRcon = require('webrconjs');
const fs = require('fs');
const path = require('path');

function readJsonConfig(filePath) {
    try {
        if (!fs.existsSync(filePath)) {
            return {};
        }

        const raw = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(raw);
    } catch (_error) {
        return {};
    }
}

function readConfigValue(config, pathParts, envName, fallbackValue) {
    let value = pathParts.reduce((acc, key) => {
        if (acc && Object.prototype.hasOwnProperty.call(acc, key)) {
            return acc[key];
        }
        return undefined;
    }, config);

    if (process.env[envName] !== undefined && process.env[envName] !== '') {
        value = process.env[envName];
    }

    return value !== undefined ? value : fallbackValue;
}

function toNumber(value, fallbackValue) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallbackValue;
}

const configPath = process.env.CONFIG_PATH || path.join(__dirname, 'config.json');
const fileConfig = readJsonConfig(configPath);
const genericCommandsPath = process.env.GENERIC_COMMANDS_PATH || path.join(__dirname, 'generic-commands.json');

function normalizeGenericCommands(items) {
    const commands = Array.isArray(items) ? items : [];
    const seen = new Set();

    return commands.map((item) => String(item || '').trim()).filter((command) => {
        const key = command.toLowerCase();
        if (!command || seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
}

function readGenericCommands() {
    const commands = normalizeGenericCommands(readJsonConfig(genericCommandsPath));
    return commands.length > 0 ? commands : ['env.time'];
}

function writeGenericCommands(commands) {
    const normalized = normalizeGenericCommands(commands);
    fs.writeFileSync(genericCommandsPath, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
    return normalized;
}

const app = express();
const webPort = toNumber(readConfigValue(fileConfig, ['web', 'port'], 'PORT', 3000), 3000);
app.use(express.json());
const playerListIdentifier = toNumber(readConfigValue(fileConfig, ['rcon', 'playerListIdentifier'], 'RCON_PLAYERLIST_IDENTIFIER', 9001), 9001);
const playerListPollMs = toNumber(readConfigValue(fileConfig, ['rcon', 'playerListPollMs'], 'RCON_PLAYERLIST_POLL_MS', 10000), 10000);
const playerListResponseWindowMs = toNumber(readConfigValue(fileConfig, ['rcon', 'playerListResponseWindowMs'], 'RCON_PLAYERLIST_RESPONSE_WINDOW_MS', 6000), 6000);
const playerListCommand = readConfigValue(fileConfig, ['rcon', 'playerListCommand'], 'RCON_PLAYERLIST_COMMAND', 'players');
const sleeperListCommand = readConfigValue(fileConfig, ['rcon', 'sleeperListCommand'], 'RCON_SLEEPERLIST_COMMAND', 'global.sleepingusers');
const sleeperListPollMs = toNumber(readConfigValue(fileConfig, ['rcon', 'sleeperListPollMs'], 'RCON_SLEEPERLIST_POLL_MS', playerListPollMs), playerListPollMs);
const serverStatusCommand = readConfigValue(fileConfig, ['rcon', 'serverStatusCommand'], 'RCON_SERVER_STATUS_COMMAND', 'global.status');
const oxideQueryTimeoutMs = toNumber(readConfigValue(fileConfig, ['oxide', 'queryTimeoutMs'], 'OXIDE_QUERY_TIMEOUT_MS', 7000), 7000);
const oxideRefreshMs = toNumber(readConfigValue(fileConfig, ['oxide', 'refreshMs'], 'OXIDE_REFRESH_MS', 60000), 60000);
const oxidePermissionMembersTemplate = readConfigValue(fileConfig, ['oxide', 'permissionMembersTemplate'], 'OXIDE_PERMISSION_MEMBERS_TEMPLATE', 'o.show perm {permission}');

const rconHost = readConfigValue(fileConfig, ['rcon', 'host'], 'RCON_HOST', 'cuthbertson-ubuntu3.local');
const rconPort = toNumber(readConfigValue(fileConfig, ['rcon', 'port'], 'RCON_PORT', 28016), 28016);
const rconPassword = readConfigValue(fileConfig, ['rcon', 'password'], 'RCON_PASSWORD');

if (!rconPassword) {
    throw new Error('RCON password must be set in config.json or RCON_PASSWORD');
}

// Keep a rolling view of the latest RCON activity for the web page.
const state = {
    connected: false,
    lastError: null,
    serverName: null,
    messages: [],
    serverMessages: [],
    players: [],
    playerColumns: [],
    playerOnlineCount: null,
    lastPlayerUpdate: null,
    sleeperPlayers: [],
    sleeperPlayerCount: null,
    lastSleeperUpdate: null,
    plugins: [],
    oxide: {
        groups: [],
        permissions: [],
        lastError: null,
        lastUpdate: null
    }
};

const pendingResponses = new Map();
const pendingResponseOrder = [];
let nextRequestIdentifier = 10000;
let lastPlayerListRequestAt = 0;
let awaitingPlayerListResponse = false;

function addMessage(message) {
    state.messages.push({
        ...message,
        timestamp: new Date().toISOString()
    });

    if (state.messages.length > 100) {
        state.messages.shift();
    }
}

function addServerMessage(message) {
    state.serverMessages.push({
        ...message,
        timestamp: new Date().toISOString()
    });

    if (state.serverMessages.length > 500) {
        state.serverMessages.shift();
    }
}

function toServerMessageText(value) {
    if (value === null || value === undefined) {
        return '';
    }

    if (typeof value === 'string') {
        return value;
    }

    if (typeof value === 'object') {
        if (typeof value.Message === 'string') {
            return value.Message;
        }
        if (typeof value.message === 'string') {
            return value.message;
        }

        try {
            return JSON.stringify(value);
        } catch (_error) {
            return String(value);
        }
    }

    return String(value);
}

function allocateRequestIdentifier() {
    nextRequestIdentifier += 1;
    if (nextRequestIdentifier > 2147483000) {
        nextRequestIdentifier = 10000;
    }
    return nextRequestIdentifier;
}

function quoteRconArg(value) {
    return '"' + String(value).replaceAll('"', '\\"') + '"';
}

function parseCommaListResponse(rawMessage) {
    const text = String(rawMessage || '').replace(/\r/g, '').trim();
    if (!text) {
        return [];
    }

    const payload = text.includes(':') ? text.slice(text.indexOf(':') + 1) : text;
    return payload
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
        .filter((item) => !/^none$/i.test(item));
}

function filterLikelyPermissions(items) {
    const list = Array.isArray(items) ? items : [];
    const filtered = list.filter((item) => {
        const value = String(item || '').trim();
        if (!value) {
            return false;
        }

        // Oxide permissions are typically dotted paths, e.g. plugin.feature.use
        return value.includes('.') || value.startsWith('oxide.');
    });

    return filtered.length > 0 ? filtered : list;
}

function isLikelyCommaListResponse(rawMessage) {
    const text = String(rawMessage || '').trim();
    if (!text) {
        return false;
    }

    if (text.includes(',')) {
        return true;
    }

    if (text.includes(':')) {
        const tail = text.slice(text.indexOf(':') + 1).trim();
        return tail.includes(',');
    }

    return false;
}

function parseOxidePluginNames(rawMessage) {
    const text = String(rawMessage || '').replace(/\r/g, '');
    if (!/^Listing\s+\d+\s+plugins:/i.test(text.trim())) {
        return [];
    }

    const names = [];
    const seen = new Set();
    text.split('\n').forEach((line) => {
        const quoted = line.match(/^\s*\d+[.)]?\s+["']([^"']+)["']/);
        const unquoted = line.match(/^\s*\d+[.)]?\s+(.+?)(?:\s+-\s+(?:Unloaded|Failed\b.*))?$/i);
        const name = String(quoted ? quoted[1] : (unquoted ? unquoted[1] : '')).trim();
        const key = name.toLowerCase();
        if (name && !seen.has(key)) {
            seen.add(key);
            names.push(name);
        }
    });

    return names;
}

function runRconQuery(command, timeoutMs = oxideQueryTimeoutMs) {
    if (!state.connected) {
        return Promise.reject(new Error('RCON is not connected'));
    }

    const identifier = allocateRequestIdentifier();

    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            if (!pendingResponses.has(identifier)) {
                return;
            }

            const orderIndex = pendingResponseOrder.indexOf(identifier);
            if (orderIndex >= 0) {
                pendingResponseOrder.splice(orderIndex, 1);
            }
            pendingResponses.delete(identifier);
            reject(new Error(`Timed out waiting for response to command: ${command}`));
        }, timeoutMs);

        pendingResponses.set(identifier, {
            resolve,
            reject,
            timeout,
            command
        });
        pendingResponseOrder.push(identifier);

        try {
            rcon.run(command, identifier);
        } catch (error) {
            clearTimeout(timeout);
            pendingResponses.delete(identifier);
            reject(error);
        }
    });
}

function buildPermissionMembersCommand(permission) {
    return oxidePermissionMembersTemplate.replace('{permission}', quoteRconArg(permission));
}

function extractServerNameFromStatus(rawMessage) {
    const text = String(rawMessage || '').replace(/\r/g, '');
    const hostnameMatch = text.match(/(?:^|\n)\s*hostname\s*:\s*(.+)$/im);
    if (!hostnameMatch) {
        return null;
    }

    const name = hostnameMatch[1].trim();
    return name || null;
}

function isLikelyServerStatusMessage(rawMessage) {
    const text = String(rawMessage || '').replace(/\r/g, '');
    if (!text.trim()) {
        return false;
    }

    return /(?:^|\n)\s*hostname\s*:/im.test(text) &&
        /(?:^|\n)\s*version\s*:/im.test(text);
}

async function refreshServerName() {
    if (!state.connected) {
        return;
    }

    try {
        const raw = await runRconQuery(serverStatusCommand);
        const name = extractServerNameFromStatus(raw);
        if (name) {
            state.serverName = name;
        }
    } catch (_error) {
        // Keep existing server name when status query fails.
    }
}

async function refreshOxideCatalog() {
    if (!state.connected) {
        return;
    }

    try {
        const groupsRaw = await runRconQuery('o.show groups');
        const permissionsRaw = await runRconQuery('o.show perms');

        if (!isLikelyCommaListResponse(groupsRaw)) {
            throw new Error(`Unexpected groups response: ${String(groupsRaw).trim()}`);
        }

        if (!isLikelyCommaListResponse(permissionsRaw)) {
            throw new Error(`Unexpected permissions response: ${String(permissionsRaw).trim()}`);
        }

        state.oxide.groups = parseCommaListResponse(groupsRaw);
        state.oxide.permissions = filterLikelyPermissions(parseCommaListResponse(permissionsRaw));
        state.oxide.lastError = null;
        state.oxide.lastUpdate = new Date().toISOString();
    } catch (error) {
        state.oxide.lastError = error && error.message ? error.message : String(error);
    }
}

async function getGroupPermissions(group) {
    const command = `o.show group ${quoteRconArg(group)}`;
    const raw = await runRconQuery(command);
    return filterLikelyPermissions(parseCommaListResponse(raw));
}

async function getPermissionMembers(permission) {
    const command = buildPermissionMembersCommand(permission);
    const raw = await runRconQuery(command);
    return parseCommaListResponse(raw);
}

async function getPlayerPermissions(player) {
    const command = `o.show player ${quoteRconArg(player)}`;
    const raw = await runRconQuery(command);
    return filterLikelyPermissions(parseCommaListResponse(raw));
}

async function setUserGroup(action, player, group) {
    const command = `o.usergroup ${action} ${quoteRconArg(player)} ${quoteRconArg(group)}`;
    const raw = await runRconQuery(command);
    return String(raw || '').trim();
}

async function grantPermission(subjectType, target, permission) {
    const oxideSubject = subjectType === 'group' ? 'group' : 'user';
    const command = `o.grant ${oxideSubject} ${quoteRconArg(target)} ${quoteRconArg(permission)}`;
    const raw = await runRconQuery(command);
    return String(raw || '').trim();
}

const rcon = new WebRcon(rconHost, rconPort);

function requestPlayerList() {
    if (!state.connected) {
        return;
    }

    try {
        lastPlayerListRequestAt = Date.now();
        awaitingPlayerListResponse = true;
        rcon.run(playerListCommand, playerListIdentifier);
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        state.lastError = message;
        addMessage({ type: 'Error', message });
    }
}

function looksLikePlayerListMessage(rawMessage) {
    const text = String(rawMessage || '');
    const lower = text.toLowerCase();

    if (!lower.trim()) {
        return false;
    }

    if (lower.includes('players online') ||
        lower.includes('no players online') ||
        lower.includes('active players') ||
        lower.includes('steamid') ||
        /\bid\s+name\s+ping\b/i.test(text)) {
        return true;
    }

    // Common Rust row format: steamid name ping connected
    if (/^\d{10,}\s+.+\s+\d+\s+\d+$/m.test(text)) {
        return true;
    }

    // Numbered list, only if multiple lines exist (reduces false matches).
    const numberedRows = text.match(/^\d+\.?\s+.+$/gm);
    if (numberedRows && numberedRows.length >= 2) {
        return true;
    }

    return false;
}

function isDefinitivePlayerListMessage(rawMessage) {
    const text = String(rawMessage || '');
    const lower = text.toLowerCase();

    if (!lower.trim()) {
        return false;
    }

    if (lower.includes('no players online')) {
        return true;
    }

    if (/\b\d+\s+players?\s+online\b/i.test(text)) {
        return true;
    }

    if (/\bsteamid\b/i.test(text) && /\bping\b/i.test(text)) {
        return true;
    }

    return false;
}

function isPlayerListRequestActive() {
    if (!lastPlayerListRequestAt) {
        return false;
    }
    return Date.now() - lastPlayerListRequestAt <= playerListResponseWindowMs;
}

function isSleeperListMessage(rawMessage) {
    const text = String(rawMessage || '').replace(/\r/g, '');
    return /(?:^|\n)\s*(?:\d+\s+)?sleeping\s+users?\s*$/im.test(text);
}

function isLikelyPlayerListFromActiveRequest(rawMessage, parsedPlayerList) {
    if (!isPlayerListRequestActive() || isSleeperListMessage(rawMessage)) {
        return false;
    }

    if (looksLikePlayerListMessage(rawMessage)) {
        return true;
    }

    const text = String(rawMessage || '');
    const lower = text.toLowerCase();
    const parsed = parsedPlayerList || { players: [] };

    const hasListShape = text.includes('\n') || text.includes(',') || /players?|steam|ping|connected|id/i.test(lower);
    const hasRows = Array.isArray(parsed.players) && parsed.players.length > 0;
    const hasNamedRows = hasRows && parsed.players.some((row) => {
        if (!row || typeof row !== 'object') {
            return false;
        }
        if (typeof row.Name === 'string' && row.Name.trim()) {
            return true;
        }
        return Object.keys(row).some((key) => /name|id|steam/i.test(key) && String(row[key] || '').trim());
    });

    return hasListShape && hasNamedRows;
}

function splitPlayerColumns(line) {
    return line.trim().split(/\s+/).map((part) => part.trim()).filter(Boolean);
}

function getPlayerTarget(row, columns) {
    const nameColumn = columns.find((column) => /name/i.test(column));
    if (nameColumn && row[nameColumn]) {
        return String(row[nameColumn]);
    }

    for (const column of columns) {
        const value = row[column];
        if (value && !/^\d+$/.test(String(value))) {
            return String(value);
        }
    }

    const firstColumn = columns[0];
    return firstColumn && row[firstColumn] ? String(row[firstColumn]) : null;
}

function parsePlayerListMessage(rawMessage) {
    const text = String(rawMessage || '');
    const lines = text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);

    const players = [];
    let columns = [];
    let onlineCount = null;

    const filteredLines = [];

    for (const line of lines) {
        if (/^(?:\d+\s+)?sleeping\s+users?$/i.test(line)) {
            break;
        }

        const onlineCountMatch = line.match(/(\d+)\s+players?\s+online/i);
        if (onlineCountMatch) {
            onlineCount = Number(onlineCountMatch[1]);
            continue;
        }

        if (/^no\s+players\s+online/i.test(line)) {
            onlineCount = 0;
            continue;
        }

        filteredLines.push(line);
    }

    if (filteredLines.length === 0) {
        return { players, columns, onlineCount };
    }

    const firstLineColumns = splitPlayerColumns(filteredLines[0]);
    const firstLineLooksLikeHeader = firstLineColumns.length > 1 &&
        firstLineColumns.every((value) => /[a-z]/i.test(value)) &&
        firstLineColumns.some((value) => /name|steam|ping|updt|dist|enId|id/i.test(value));

    let rowStartIndex = 0;
    if (firstLineLooksLikeHeader) {
        columns = firstLineColumns;
        rowStartIndex = 1;
    }

    for (let i = rowStartIndex; i < filteredLines.length; i += 1) {
        const line = filteredLines[i];

        if (/players?\s+online|active players|steamid\s+/i.test(line)) {
            continue;
        }

        if (columns.length > 0) {
            let row = null;
            const values = splitPlayerColumns(line);

            if (values.length === columns.length) {
                row = {};
                columns.forEach((column, index) => {
                    row[column] = values[index];
                });
            } else {
                const rustColumnsMatch = line.match(/^(\d{10,})\s+(.+?)\s+(\d+)\s+(\d+)$/);
                if (rustColumnsMatch) {
                    row = {};
                    columns.forEach((column) => {
                        if (/steam|id/i.test(column)) {
                            row[column] = rustColumnsMatch[1];
                        } else if (/name/i.test(column)) {
                            row[column] = rustColumnsMatch[2];
                        } else if (/ping/i.test(column)) {
                            row[column] = rustColumnsMatch[3];
                        } else if (/connected|time/i.test(column)) {
                            row[column] = rustColumnsMatch[4];
                        }
                    });
                }
            }

            if (row) {
                const target = getPlayerTarget(row, columns);
                players.push({ ...row, _target: target });
                continue;
            }
        }

        const quotedNameMatch = line.match(/"([^"]+)"/);
        if (quotedNameMatch) {
            players.push({ Name: quotedNameMatch[1], _target: quotedNameMatch[1] });
            if (columns.length === 0) {
                columns = ['Name'];
            }
            continue;
        }

        const numberedNameMatch = line.match(/^\d+\.?\s+(.+)$/);
        if (numberedNameMatch) {
            players.push({ Name: numberedNameMatch[1], _target: numberedNameMatch[1] });
            if (columns.length === 0) {
                columns = ['Name'];
            }
            continue;
        }

        // Matches common Rust line format: steamid name ping connected
        const rustColumnsMatch = line.match(/^(\d{10,})\s+(.+?)\s+(\d+)\s+(\d+)$/);
        if (rustColumnsMatch) {
            if (columns.length === 0) {
                columns = ['SteamID', 'Name', 'Ping', 'Connected'];
            }
            players.push({
                SteamID: rustColumnsMatch[1],
                Name: rustColumnsMatch[2],
                Ping: rustColumnsMatch[3],
                Connected: rustColumnsMatch[4],
                _target: rustColumnsMatch[2]
            });
            continue;
        }

        if (columns.length === 0) {
            // Avoid treating arbitrary command output lines as player names.
            continue;
        }
    }

    return { players, columns, onlineCount };
}

function parseSleeperListMessage(rawMessage) {
    const text = String(rawMessage || '').replace(/\r/g, '');
    const lines = text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);

    const sleepersById = new Map();
    let reportedCount = null;

    for (const line of lines) {
        if (/^\s*<.*>\s*$/.test(line)) {
            continue;
        }

        const countMatch = line.match(/^(\d+)\s+sleeping\s+users?/i);
        if (countMatch) {
            reportedCount = Number(countMatch[1]);
            continue;
        }

        const playerMatch = line.match(/^(\d{10,})\s*(?::|\s)\s*(.+)$/);
        if (playerMatch) {
            const name = playerMatch[2].trim().replace(/^"|"$/g, '');
            sleepersById.set(playerMatch[1].trim(), {
                id: playerMatch[1].trim(),
                name
            });
        }
    }

    const sleepers = Array.from(sleepersById.values());
    return {
        sleepers,
        count: sleepers.length > 0 || reportedCount === null ? sleepers.length : reportedCount
    };
}

async function refreshSleeperPlayers() {
    if (!state.connected) {
        return;
    }

    try {
        const raw = await runRconQuery(sleeperListCommand);
        const parsed = parseSleeperListMessage(raw);
        state.sleeperPlayers = parsed.sleepers;
        state.sleeperPlayerCount = parsed.count;
        state.lastSleeperUpdate = new Date().toISOString();
    } catch (_error) {
        // Keep last known sleeper list when query fails.
    }
}

async function refreshPluginCatalog() {
    const raw = await runRconQuery('o.plugins');
    const pluginNames = parseOxidePluginNames(raw);
    if (pluginNames.length === 0) {
        throw new Error('Unexpected o.plugins response');
    }
    state.plugins = pluginNames;
}

rcon.on('connect', () => {
    state.connected = true;
    state.lastError = null;
    addMessage({ type: 'System', message: 'Connected to RCON server' });

    refreshServerName();
    requestPlayerList();
    refreshSleeperPlayers();
    refreshPluginCatalog().catch((error) => {
        const message = error && error.message ? error.message : String(error);
        addMessage({ type: 'Error', message: `Failed to load plugin list: ${message}` });
    });
    refreshOxideCatalog().catch((error) => {
        const message = error && error.message ? error.message : String(error);
        state.oxide.lastError = message;
    });
});

rcon.on('disconnect', () => {
    state.connected = false;

    for (const [identifier, pending] of pendingResponses.entries()) {
        clearTimeout(pending.timeout);
        pending.reject(new Error(`RCON disconnected before response (${identifier})`));
        pendingResponses.delete(identifier);
    }
    pendingResponseOrder.length = 0;

    state.players = [];
    state.serverMessages = [];
    state.playerColumns = [];
    state.playerOnlineCount = null;
    state.sleeperPlayers = [];
    state.sleeperPlayerCount = null;
    state.lastSleeperUpdate = null;
    awaitingPlayerListResponse = false;
    state.oxide.groups = [];
    state.oxide.permissions = [];
    state.oxide.lastUpdate = null;
    addMessage({ type: 'System', message: 'Disconnected from RCON server' });
});

rcon.on('message', (msg) => {
    const identifier = Number(msg.Identifier ?? msg.identifier ?? 0);
    const rawMessage = msg.Message ?? msg.message ?? '';
    const rawMessageText = toServerMessageText(rawMessage);
    const pluginNames = parseOxidePluginNames(rawMessageText);
    if (pluginNames.length > 0) {
        state.plugins = pluginNames;
    }
    const isEmptyScheduledPlayerList = /^\s*no\s+players\s+online\b/i.test(rawMessageText) &&
        (identifier === playerListIdentifier || awaitingPlayerListResponse);
    const isScheduledSleeperList = isSleeperListMessage(rawMessageText);

    if (!isEmptyScheduledPlayerList && !isScheduledSleeperList) {
        addServerMessage({
            type: msg.type || 'Message',
            identifier,
            message: rawMessageText
        });
    }

    const pending = pendingResponses.get(identifier);
    if (pending) {
        clearTimeout(pending.timeout);
        const orderIndex = pendingResponseOrder.indexOf(identifier);
        if (orderIndex >= 0) {
            pendingResponseOrder.splice(orderIndex, 1);
        }
        pendingResponses.delete(identifier);
        if (pending.command !== sleeperListCommand) {
            addServerMessage({
                type: 'CommandResponse',
                identifier,
                message: `${pending.command} => ${rawMessageText}`
            });
        }
        pending.resolve(rawMessageText);
        return;
    }

    // Some RCON bridges do not preserve request identifiers.
    // First, try to match status output to an in-flight status command.
    if (isLikelyServerStatusMessage(rawMessageText)) {
        const statusPendingIdentifier = pendingResponseOrder.find((requestIdentifier) => {
            const pendingEntry = pendingResponses.get(requestIdentifier);
            if (!pendingEntry) {
                return false;
            }
            return pendingEntry.command === serverStatusCommand;
        });

        if (statusPendingIdentifier !== undefined) {
            const statusPending = pendingResponses.get(statusPendingIdentifier);
            if (statusPending) {
                clearTimeout(statusPending.timeout);
                pendingResponses.delete(statusPendingIdentifier);
                const orderIndex = pendingResponseOrder.indexOf(statusPendingIdentifier);
                if (orderIndex >= 0) {
                    pendingResponseOrder.splice(orderIndex, 1);
                }
                addServerMessage({
                    type: 'CommandResponse',
                    identifier: statusPendingIdentifier,
                    message: `${statusPending.command} => ${rawMessageText}`
                });
                statusPending.resolve(rawMessageText);
                return;
            }
        }
    }

    const parsedPlayerList = parsePlayerListMessage(rawMessageText);
    const isPlayerListReply = identifier === playerListIdentifier ||
        isLikelyPlayerListFromActiveRequest(rawMessageText, parsedPlayerList) ||
        (awaitingPlayerListResponse && isDefinitivePlayerListMessage(rawMessageText));

    if (isPlayerListReply) {
        state.players = parsedPlayerList.players;
        state.playerColumns = parsedPlayerList.columns;
        state.playerOnlineCount = parsedPlayerList.onlineCount;
        state.lastPlayerUpdate = new Date().toISOString();
        lastPlayerListRequestAt = 0;
        awaitingPlayerListResponse = false;
        return;
    }

    // Some RCON bridges do not preserve request identifiers.
    // Fallback: if there is a pending query, consume the next non-playerlist message.
    if (pendingResponseOrder.length > 0 && rawMessage) {
        const fallbackIdentifier = pendingResponseOrder.find((requestIdentifier) => {
            const pendingEntry = pendingResponses.get(requestIdentifier);
            if (!pendingEntry) {
                return false;
            }

            // Leave status command responses for status matcher above.
            return pendingEntry.command !== serverStatusCommand;
        });

        if (fallbackIdentifier === undefined) {
            return;
        }

        const fallbackPending = pendingResponses.get(fallbackIdentifier);
        if (fallbackPending) {
            clearTimeout(fallbackPending.timeout);
            pendingResponses.delete(fallbackIdentifier);
            const orderIndex = pendingResponseOrder.indexOf(fallbackIdentifier);
            if (orderIndex >= 0) {
                pendingResponseOrder.splice(orderIndex, 1);
            }
            if (fallbackPending.command !== sleeperListCommand) {
                addServerMessage({
                    type: 'CommandResponse',
                    identifier: fallbackIdentifier,
                    message: `${fallbackPending.command} => ${rawMessageText}`
                });
            }
            fallbackPending.resolve(rawMessageText);
            return;
        }
    }

    if (msg.type === 'Generic') {
        addMessage({ type: 'Generic', message: msg.message });
    } else {
        addMessage({ type: msg.type || 'Message', message: JSON.stringify(msg) });
    }
});

rcon.on('error', (err) => {
    const message = err && err.message ? err.message : String(err);
    state.lastError = message;
    addMessage({ type: 'Error', message });
});

app.get('/api/rcon', (_req, res) => {
    res.json({
        connected: state.connected,
        lastError: state.lastError,
        serverName: state.serverName,
        messages: state.messages,
        serverMessages: state.serverMessages,
        players: state.players,
        playerColumns: state.playerColumns,
        playerOnlineCount: state.playerOnlineCount,
        lastPlayerUpdate: state.lastPlayerUpdate,
        sleeperPlayers: state.sleeperPlayers,
        sleeperPlayerCount: state.sleeperPlayerCount,
        lastSleeperUpdate: state.lastSleeperUpdate,
        plugins: state.plugins
    });
});

app.get('/api/oxide', (_req, res) => {
    res.json({
        connected: state.connected,
        groups: state.oxide.groups,
        permissions: state.oxide.permissions,
        lastError: state.oxide.lastError,
        lastUpdate: state.oxide.lastUpdate
    });
});

app.get('/api/generic-commands', (_req, res) => {
    res.json({ commands: readGenericCommands() });
});

app.put('/api/generic-commands', (req, res) => {
    try {
        const commands = writeGenericCommands(req.body && req.body.commands);
        return res.json({ commands });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        return res.status(500).json({ error: message });
    }
});

app.post('/api/oxide/refresh', async (_req, res) => {
    try {
        await refreshOxideCatalog();
        return res.json({
            groups: state.oxide.groups,
            permissions: state.oxide.permissions,
            lastError: state.oxide.lastError,
            lastUpdate: state.oxide.lastUpdate
        });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        return res.status(500).json({ error: message });
    }
});

app.post('/api/oxide/group-permissions', async (req, res) => {
    const group = (req.body && req.body.group ? String(req.body.group) : '').trim();
    if (!group) {
        return res.status(400).json({ error: 'Group is required' });
    }

    try {
        const permissions = await getGroupPermissions(group);
        return res.json({ group, permissions });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        return res.status(500).json({ error: message });
    }
});

app.post('/api/oxide/permission-members', async (req, res) => {
    const permission = (req.body && req.body.permission ? String(req.body.permission) : '').trim();
    if (!permission) {
        return res.status(400).json({ error: 'Permission is required' });
    }

    try {
        const members = await getPermissionMembers(permission);
        return res.json({ permission, members });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        return res.status(500).json({ error: message });
    }
});

app.post('/api/oxide/player-permissions', async (req, res) => {
    const player = (req.body && req.body.player ? String(req.body.player) : '').trim();
    if (!player) {
        return res.status(400).json({ error: 'Player is required' });
    }

    try {
        const permissions = await getPlayerPermissions(player);
        return res.json({ player, permissions });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        return res.status(500).json({ error: message });
    }
});

app.post('/api/oxide/usergroup', async (req, res) => {
    const action = (req.body && req.body.action ? String(req.body.action) : '').trim().toLowerCase();
    const player = (req.body && req.body.player ? String(req.body.player) : '').trim();
    const group = (req.body && req.body.group ? String(req.body.group) : '').trim();

    if (!['add', 'remove'].includes(action)) {
        return res.status(400).json({ error: 'Action must be add or remove' });
    }

    if (!player || !group) {
        return res.status(400).json({ error: 'Player and group are required' });
    }

    try {
        const response = await setUserGroup(action, player, group);
        addMessage({ type: 'Command', message: `o.usergroup ${action} ${player} ${group}` });
        return res.json({ ok: true, response });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        return res.status(500).json({ error: message });
    }
});

app.post('/api/oxide/grant-permission', async (req, res) => {
    const subjectType = (req.body && req.body.subjectType ? String(req.body.subjectType) : '').trim().toLowerCase();
    const target = (req.body && req.body.target ? String(req.body.target) : '').trim();
    const permission = (req.body && req.body.permission ? String(req.body.permission) : '').trim();

    if (!['group', 'player'].includes(subjectType)) {
        return res.status(400).json({ error: 'subjectType must be group or player' });
    }

    if (!target || !permission) {
        return res.status(400).json({ error: 'Target and permission are required' });
    }

    try {
        const response = await grantPermission(subjectType, target, permission);
        addMessage({ type: 'Command', message: `o.grant ${subjectType} ${target} ${permission}` });
        return res.json({ ok: true, response });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        return res.status(500).json({ error: message });
    }
});

app.post('/api/rcon/command', (req, res) => {
    const command = (req.body && req.body.command ? String(req.body.command) : '').trim();

    if (!command) {
        return res.status(400).json({ error: 'Command is required' });
    }

    if (!state.connected) {
        return res.status(503).json({ error: 'RCON is not connected' });
    }

    try {
        rcon.run(command, 0);
        addMessage({ type: 'Command', message: command });
        return res.json({ ok: true });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        state.lastError = message;
        addMessage({ type: 'Error', message });
        return res.status(500).json({ error: message });
    }
});

app.get('/favicon.ico', (_req, res) => {
    res.sendFile(path.join(__dirname, 'favicon.ico'));
});

app.get('/', (_req, res) => {
    res.type('html').send(`<!doctype html>
<html lang="en">
<head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="icon" href="/favicon.ico" sizes="any" />
    <title>RCON Monitor</title>
    <style>
        :root {
            --bg: #0b1020;
            --panel: #151b31;
            --text: #eef2ff;
            --muted: #9aa7d3;
            --ok: #39d98a;
            --bad: #ff6b6b;
            --accent: #4cc9f0;
            --border: #2a3358;
        }
        * { box-sizing: border-box; }
        body {
            margin: 0;
            font-family: "Segoe UI", Tahoma, sans-serif;
            background: radial-gradient(circle at top, #141b35, var(--bg) 55%);
            color: var(--text);
            min-height: 100vh;
            padding: 24px;
        }
        .card {
            width: 90vw;
            height: calc(100dvh - 48px);
            min-height: 0;
            margin: 0 auto;
            background: var(--panel);
            border: 1px solid var(--border);
            border-radius: 14px;
            box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
            display: flex;
            flex-direction: column;
        }
        .copyright {
            border-top: 1px solid var(--border);
            padding: 10px 20px;
            color: var(--muted);
            font-size: 12px;
            text-align: center;
            flex-shrink: 0;
        }
        .header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 18px 20px;
            border-bottom: 1px solid var(--border);
            gap: 18px;
            flex-wrap: wrap;
        }
        .header-actions {
            display: flex;
            align-items: center;
            gap: 14px;
        }
        .resource-select {
            max-width: 290px;
            border: 1px solid var(--border);
            border-radius: 6px;
            background: #111930;
            color: var(--text);
            padding: 8px;
        }
        .layout {
            display: grid;
            grid-template-columns: 1fr 560px;
            gap: 0;
            flex: 1;
            min-height: 0;
        }
        .main-pane {
            min-width: 0;
            min-height: 0;
            display: flex;
            flex-direction: column;
        }
        .players-pane {
            border-left: 1px solid var(--border);
            background: rgba(11, 16, 32, 0.45);
            padding: 12px;
            display: flex;
            flex-direction: column;
            min-height: 0;
        }
        .side-panel {
            margin-top: 12px;
            border: 1px solid var(--border);
            border-radius: 8px;
            background: rgba(14, 20, 40, 0.8);
            overflow: hidden;
            flex-shrink: 0;
        }
        .side-panel:first-child {
            margin-top: 0;
        }
        .side-panel-summary {
            cursor: pointer;
            padding: 10px;
            font-size: 13px;
            font-weight: 700;
            color: var(--text);
            user-select: none;
        }
        .side-panel[open] .side-panel-summary {
            border-bottom: 1px solid var(--border);
        }
        .side-panel-body {
            padding: 10px;
        }
        .players-title {
            margin: 0;
            font-size: 14px;
            color: var(--muted);
            text-transform: uppercase;
            letter-spacing: 0.06em;
        }
        .players-meta {
            margin-top: 6px;
            font-size: 12px;
            color: var(--muted);
        }
        .players-list {
            list-style: none;
            margin: 10px 0 0;
            padding: 0;
            max-height: 28vh;
            height: 28vh;
            overflow-y: auto;
            overflow-x: hidden;
            border: 1px solid var(--border);
            border-radius: 8px;
            flex-shrink: 0;
        }
        .sleepers-title {
            margin: 12px 0 0;
            font-size: 13px;
            color: var(--muted);
            text-transform: uppercase;
            letter-spacing: 0.05em;
        }
        .sleepers-meta {
            margin-top: 6px;
            font-size: 12px;
            color: var(--muted);
        }
        .sleepers-list {
            list-style: none;
            margin: 8px 0 0;
            padding: 0;
            max-height: 18vh;
            overflow-y: auto;
            overflow-x: hidden;
            border: 1px solid var(--border);
            border-radius: 8px;
        }
        .sleepers-list li {
            padding: 8px 10px;
            border-top: 1px solid var(--border);
            font-size: 13px;
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 8px;
        }
        .sleepers-list li:first-child {
            border-top: none;
        }
        .sleeper-name {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .sleeper-id {
            color: var(--muted);
            font-size: 12px;
            white-space: nowrap;
        }
        .players-list li {
            padding: 8px 10px;
            border-top: 1px solid var(--border);
            font-size: 13px;
            display: grid;
            grid-template-columns: 1fr auto;
            gap: 10px;
            align-items: center;
        }
        .players-list li:first-child {
            border-top: none;
        }
        .player-name {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .player-copy {
            border: 0;
            background: transparent;
            padding: 0;
            color: inherit;
            font: inherit;
            text-align: left;
            cursor: copy;
        }
        .player-copy:hover,
        .player-copy:focus-visible {
            color: var(--accent);
            text-decoration: underline;
        }
        .player-actions {
            display: inline-flex;
            gap: 6px;
        }
        .player-action {
            border: 1px solid var(--border);
            border-radius: 6px;
            background: #101936;
            color: var(--text);
            padding: 4px 8px;
            font-size: 11px;
            font-weight: 700;
            cursor: pointer;
        }
        .player-action:hover {
            border-color: var(--accent);
        }
        .player-action.ban {
            color: #ffd2d2;
            border-color: rgba(255, 107, 107, 0.45);
        }
        .players-empty {
            color: var(--muted);
            font-style: italic;
            display: block;
        }
        .player-main {
            min-width: 0;
            display: flex;
            align-items: center;
            gap: 8px;
            white-space: nowrap;
            overflow: hidden;
        }
        .player-id {
            color: var(--muted);
            font-size: 12px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .oxide-panel {
            min-height: 0;
        }
        .oxide-panel .side-panel-body {
            max-height: 42vh;
            overflow-y: auto;
        }
        .generic-panel .side-panel-body {
            max-height: 22vh;
            overflow-y: auto;
        }
        .generic-list {
            list-style: none;
            margin: 0;
            padding: 0;
            border: 1px solid var(--border);
            border-radius: 8px;
            overflow: hidden;
        }
        .generic-list li {
            display: grid;
            grid-template-columns: 1fr auto;
            gap: 6px;
            align-items: center;
            padding: 6px 8px;
            border-top: 1px solid var(--border);
            font-size: 12px;
        }
        .generic-list li:first-child {
            border-top: none;
        }
        .generic-cmd {
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .generic-actions {
            display: inline-flex;
            gap: 4px;
        }
        .generic-btn {
            border: 1px solid var(--border);
            border-radius: 6px;
            background: #111930;
            color: var(--text);
            font-size: 11px;
            padding: 3px 6px;
            cursor: pointer;
        }
        .generic-add {
            display: grid;
            grid-template-columns: 1fr auto;
            gap: 6px;
            margin-top: 8px;
        }
        .oxide-title {
            margin: 0;
            font-size: 13px;
            color: var(--text);
        }
        .oxide-meta {
            margin: 4px 0 10px;
            font-size: 11px;
            color: var(--muted);
        }
        .oxide-help {
            margin: 0 0 10px;
            font-size: 11px;
            color: var(--muted);
            line-height: 1.35;
        }
        .oxide-grid {
            display: grid;
            grid-template-columns: 1fr;
            gap: 6px;
        }
        .oxide-grid label {
            font-size: 11px;
            color: var(--muted);
        }
        .oxide-select {
            width: 100%;
            border: 1px solid var(--border);
            border-radius: 6px;
            background: #111930;
            color: var(--text);
            padding: 7px 8px;
            font-size: 12px;
        }
        .oxide-input {
            width: 100%;
            border: 1px solid var(--border);
            border-radius: 6px;
            background: #111930;
            color: var(--text);
            padding: 7px 8px;
            font-size: 12px;
        }
        .oxide-section-title {
            margin: 12px 0 6px;
            font-size: 11px;
            color: var(--muted);
            text-transform: uppercase;
            letter-spacing: 0.05em;
        }
        .oxide-row {
            display: grid;
            grid-template-columns: 1fr auto;
            gap: 6px;
            margin-top: 10px;
        }
        .oxide-button {
            border: 1px solid var(--border);
            border-radius: 6px;
            background: #1a2547;
            color: var(--text);
            padding: 7px 8px;
            font-size: 12px;
            cursor: pointer;
        }
        .oxide-button:disabled {
            opacity: 0.6;
            cursor: not-allowed;
        }
        .oxide-error {
            margin-top: 8px;
            font-size: 11px;
            color: #ffc9c9;
            display: none;
        }
        .status {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            font-weight: 600;
        }
        .dot {
            width: 10px;
            height: 10px;
            border-radius: 50%;
            background: var(--bad);
            box-shadow: 0 0 8px var(--bad);
        }
        .dot.connected {
            background: var(--ok);
            box-shadow: 0 0 8px var(--ok);
        }
        .meta {
            color: var(--muted);
            font-size: 14px;
        }
        .error {
            margin: 14px 20px 0;
            color: #ffd7d7;
            background: rgba(255, 80, 80, 0.12);
            border: 1px solid rgba(255, 107, 107, 0.35);
            border-radius: 10px;
            padding: 10px;
            display: none;
        }
        .messages {
            list-style: none;
            margin: 0;
            padding: 0;
            max-height: none;
            flex: 1;
            overflow-y: scroll;
            overflow-x: hidden;
        }
        .tabs {
            display: flex;
            gap: 8px;
            padding: 12px 20px 0;
            flex-wrap: wrap;
        }
        .tab {
            border: 1px solid var(--border);
            background: #0e1428;
            color: var(--muted);
            border-radius: 999px;
            padding: 6px 12px;
            font-size: 12px;
            font-weight: 700;
            cursor: pointer;
        }
        .tab.active {
            color: #04121a;
            border-color: transparent;
            background: linear-gradient(135deg, #33b1ff, #4cc9f0);
        }
        .command-bar {
            display: grid;
            grid-template-columns: minmax(0, 1fr) auto auto;
            gap: 10px;
            padding: 14px 20px;
            border-top: 1px solid var(--border);
        }
        .chat-bar {
            display: grid;
            grid-template-columns: 1fr auto;
            gap: 10px;
            padding: 0 20px 14px;
        }
        .command-input {
            width: 100%;
            border: 1px solid var(--border);
            background: #0e1428;
            color: var(--text);
            border-radius: 10px;
            padding: 10px 12px;
            font-size: 14px;
            font-family: "Consolas", "Courier New", monospace;
        }
        .command-input:focus {
            outline: none;
            border-color: var(--accent);
            box-shadow: 0 0 0 3px rgba(76, 201, 240, 0.2);
        }
        .send-button {
            border: 0;
            border-radius: 10px;
            background: linear-gradient(135deg, #33b1ff, #4cc9f0);
            color: #04121a;
            font-weight: 700;
            padding: 10px 14px;
            cursor: pointer;
        }
        .send-button:disabled {
            opacity: 0.6;
            cursor: not-allowed;
        }
        .clear-button {
            border: 1px solid var(--border);
            border-radius: 10px;
            background: #0e1428;
            color: var(--muted);
            font-weight: 700;
            padding: 10px 14px;
            cursor: pointer;
        }
        .clear-button:hover,
        .clear-button:focus-visible {
            border-color: var(--accent);
            color: var(--text);
        }
        .messages li {
            border-top: 1px solid var(--border);
            padding: 12px 20px;
            font-family: "Consolas", "Courier New", monospace;
            font-size: 14px;
            line-height: 1.5;
            white-space: pre-wrap;
            word-break: break-word;
        }
        .messages li:first-child { border-top: none; }
        .chat-user-id {
            color: var(--muted);
            margin-right: 8px;
        }
        .tag {
            color: var(--accent);
            margin-right: 8px;
            font-weight: 700;
        }
        .screen-flash {
            position: fixed;
            inset: 0;
            pointer-events: none;
            opacity: 0;
            z-index: 9999;
        }
        .screen-flash.grey {
            animation: flashGrey 280ms ease-out;
        }
        .screen-flash.red {
            animation: flashRed 380ms ease-out;
        }
        @keyframes flashGrey {
            0% { opacity: 0; }
            20% { opacity: 0.38; background: #a4adb9; }
            100% { opacity: 0; background: #a4adb9; }
        }
        @keyframes flashRed {
            0% { opacity: 0; }
            18% { opacity: 0.45; background: #ff3b3b; }
            100% { opacity: 0; background: #ff3b3b; }
        }
        @media (max-width: 900px) {
            .card {
                height: auto;
                min-height: calc(100dvh - 48px);
            }
            .layout {
                grid-template-columns: 1fr;
            }
            .messages {
                flex: none;
                height: clamp(12rem, 45dvh, 32rem);
            }
            .players-pane {
                border-left: none;
                border-top: 1px solid var(--border);
            }
            .players-list {
                max-height: 26vh;
                height: auto;
            }
        }
    </style>
</head>
<body>
    <div id="screen-flash" class="screen-flash"></div>
    <section class="card">
        <div class="header">
            <div>
                <h1 id="server-title" style="margin:0 0 6px">RCON Live Monitor</h1>
                <div class="meta">Host: ${rconHost}:${rconPort}</div>
            </div>
            <div class="header-actions">
                <select id="resource-links" class="resource-select" aria-label="Rust administration resources">
                    <option value="">Rust resources...</option>
                    <option value="https://github.com/carny666/myRcon">myRcon on GitHub</option>
                    <option value="https://www.corrosionhour.com/rust-admin-commands/">Rust Console Commands (Corrosion Hour)</option>
                    <option value="https://oxidemod.org/threads/server-commands-for-rust.6404/">Rust Console Commands (Oxide/Umod)</option>
                    <option value="https://www.gameserverkings.com/knowledge-base/rust/oxide-permissions-101/">Oxide Permissions 101</option>
                    <option value="https://umod.org/plugins">UMod/Oxide Plugins</option>
                    <option value="https://codefling.com/">CodeFling Plugins</option>
                    <option value="https://lone.design/">Lone Design Plugins</option>
                    <option value="https://chaoscode.io/">Chaos Code Plugins</option>
                    <option value="https://rust-keiroxcustommaps.com/">Keirox Custom Maps</option>
                </select>
                <select id="plugin-links" class="resource-select" aria-label="Installed plugin links" disabled>
                    <option value="">Run o.plugins to list plugins...</option>
                </select>
                <div class="status">
                    <span id="dot" class="dot"></span>
                    <span id="status-text">Disconnected</span>
                </div>
            </div>
        </div>
        <div class="layout">
            <div class="main-pane">
                <div id="error" class="error"></div>
                <div id="tabs" class="tabs"></div>
                <ul id="messages" class="messages"></ul>
                <form id="command-form" class="command-bar">
                    <input
                        id="command-input"
                        class="command-input"
                        type="text"
                        placeholder="Enter server command, e.g. status"
                        autocomplete="off"
                    />
                    <button id="send-button" class="send-button" type="submit">Send Command</button>
                    <button id="clear-button" class="clear-button" type="button">Clear</button>
                </form>
                <form id="chat-form" class="chat-bar">
                    <input
                        id="chat-input"
                        class="command-input"
                        type="text"
                        placeholder="Enter chat message to broadcast"
                        autocomplete="off"
                    />
                    <button id="chat-send-button" class="send-button" type="submit">Send Chat</button>
                </form>
            </div>
            <aside class="players-pane">
                <details class="side-panel" open>
                    <summary class="side-panel-summary">User List</summary>
                    <div class="side-panel-body">
                        <h2 class="players-title">Players</h2>
                        <div id="players-meta" class="players-meta">0 online</div>
                        <ul id="players-list" class="players-list"></ul>
                        <h3 class="sleepers-title">Sleeper Players</h3>
                        <div id="sleepers-meta" class="sleepers-meta">0 sleepers</div>
                        <ul id="sleepers-list" class="sleepers-list"></ul>
                    </div>
                </details>

                <details class="side-panel generic-panel">
                    <summary class="side-panel-summary">Generic Commands</summary>
                    <div class="side-panel-body">
                        <ul id="generic-command-list" class="generic-list"></ul>
                        <div class="generic-add">
                            <input id="generic-command-new" class="oxide-input" placeholder="Add command (e.g. env.time)" />
                            <button id="generic-command-add" type="button" class="oxide-button">Add</button>
                        </div>
                    </div>
                </details>

                <details class="side-panel oxide-panel">
                    <summary class="side-panel-summary">Oxide</summary>
                    <div class="side-panel-body">
                    <h3 class="oxide-title">Oxide</h3>
                    <div id="oxide-meta" class="oxide-meta">Waiting for data...</div>
                    <div class="oxide-help">Choose command, privilege, and group values, then append them into the server command input.</div>

                    <div class="oxide-grid">
                        <label for="oxide-command-select">Command</label>
                        <div class="oxide-row">
                            <select id="oxide-command-select" class="oxide-select">
                                <option value="o.grant">o.grant</option>
                                <option value="o.revoke">o.revoke</option>
                                <option value="o.show">o.show</option>
                            </select>
                            <button id="oxide-command-append" type="button" class="oxide-button">Append</button>
                        </div>

                        <label for="oxide-permission-select">Privileges</label>
                        <div class="oxide-row">
                            <select id="oxide-permission-select" class="oxide-select"></select>
                            <button id="oxide-permission-append" type="button" class="oxide-button">Append</button>
                        </div>

                        <label for="oxide-group-select">Groups</label>
                        <div class="oxide-row">
                            <select id="oxide-group-select" class="oxide-select"></select>
                            <button id="oxide-group-append" type="button" class="oxide-button">Append</button>
                        </div>
                    </div>

                    <div class="oxide-row">
                        <button id="oxide-refresh" type="button" class="oxide-button">Refresh Oxide Data</button>
                    </div>

                    <div id="oxide-error" class="oxide-error"></div>
                    </div>
                </details>
            </aside>
        </div>
    </section>

    <script>
        const dot = document.getElementById('dot');
        const statusText = document.getElementById('status-text');
        const errorBox = document.getElementById('error');
        const tabsContainer = document.getElementById('tabs');
        const messagesList = document.getElementById('messages');
        const commandForm = document.getElementById('command-form');
        const commandInput = document.getElementById('command-input');
        const sendButton = document.getElementById('send-button');
        const clearButton = document.getElementById('clear-button');
        const chatForm = document.getElementById('chat-form');
        const chatInput = document.getElementById('chat-input');
        const chatSendButton = document.getElementById('chat-send-button');
        const serverTitle = document.getElementById('server-title');
        const resourceLinks = document.getElementById('resource-links');
        const pluginLinks = document.getElementById('plugin-links');
        const genericCommandList = document.getElementById('generic-command-list');
        const genericCommandNew = document.getElementById('generic-command-new');
        const genericCommandAdd = document.getElementById('generic-command-add');
        const playersMeta = document.getElementById('players-meta');
        const playersList = document.getElementById('players-list');
        const sleepersMeta = document.getElementById('sleepers-meta');
        const sleepersList = document.getElementById('sleepers-list');
        const oxideMeta = document.getElementById('oxide-meta');
        const oxideError = document.getElementById('oxide-error');
        const oxideCommandSelect = document.getElementById('oxide-command-select');
        const oxidePermissionSelect = document.getElementById('oxide-permission-select');
        const oxideGroupSelect = document.getElementById('oxide-group-select');
        const oxideCommandAppend = document.getElementById('oxide-command-append');
        const oxidePermissionAppend = document.getElementById('oxide-permission-append');
        const oxideGroupAppend = document.getElementById('oxide-group-append');
        const oxideRefresh = document.getElementById('oxide-refresh');
        let selectedType = 'All';
        let latestPlayers = [];
        const commandHistory = [];
        let commandHistoryCursor = null;
        let commandDraftBeforeHistory = '';
        const genericCommandsStorageKey = 'myrcon.genericCommands.v1';
        let genericCommands = [];
        let oxideCache = {
            groups: [],
            permissions: []
        };
        const screenFlash = document.getElementById('screen-flash');
        let lastKnownPlayerCount = null;
        let lastSeenServerMessageKey = null;
        let awaitingPluginList = false;
        let installedPlugins = [];

        function triggerScreenFlash(kind) {
            if (!screenFlash || (kind !== 'grey' && kind !== 'red')) {
                return;
            }

            screenFlash.classList.remove('grey');
            screenFlash.classList.remove('red');
            // Force reflow so the same flash class can retrigger rapidly.
            void screenFlash.offsetWidth;
            screenFlash.classList.add(kind);
        }

        function isDeathMessage(text) {
            const value = String(text || '').toLowerCase();
            if (!value.trim()) {
                return false;
            }

            return value.includes(' was killed ') ||
                value.includes(' died ') ||
                value.includes(' has died') ||
                value.includes(' killed by ') ||
                /^death\b/i.test(value);
        }

        function getNewServerMessages(serverMessages) {
            const list = Array.isArray(serverMessages) ? serverMessages : [];
            if (list.length === 0) {
                return [];
            }

            if (!lastSeenServerMessageKey) {
                const last = list[list.length - 1];
                lastSeenServerMessageKey = String(last.timestamp || '') + '|' + String(last.type || '') + '|' + String(last.message || '');
                return [];
            }

            let matchIndex = -1;
            for (let i = list.length - 1; i >= 0; i -= 1) {
                const item = list[i];
                const key = String(item.timestamp || '') + '|' + String(item.type || '') + '|' + String(item.message || '');
                if (key === lastSeenServerMessageKey) {
                    matchIndex = i;
                    break;
                }
            }

            const nextItems = matchIndex >= 0 ? list.slice(matchIndex + 1) : list;
            const last = list[list.length - 1];
            lastSeenServerMessageKey = String(last.timestamp || '') + '|' + String(last.type || '') + '|' + String(last.message || '');
            return nextItems;
        }

        function escapeHtml(value) {
            return String(value)
                .replaceAll('&', '&amp;')
                .replaceAll('<', '&lt;')
                .replaceAll('>', '&gt;')
                .replaceAll('"', '&quot;')
                .replaceAll("'", '&#39;');
        }

        function parsePluginNames(value) {
            const text = String(value || '').replace(/\\r/g, '');
            const names = [];
            const seen = new Set();

            text.split('\\n').forEach((line) => {
                const trimmed = line.trim();
                if (!trimmed || /^(?:listing\\s+\\d+\\s+|installed\\s+)?plugins?\\s*(?:\\(|:|$)/i.test(trimmed)) {
                    return;
                }

                const quoted = trimmed.match(/["']([^"']+)["']/);
                const numbered = trimmed.match(/^\\s*\\d+[.)]?\\s+(.+?)(?:\\s+v?\\d+(?:\\.\\d+)+.*)?$/i);
                const name = String(quoted ? quoted[1] : (numbered ? numbered[1] : ''))
                    .replace(/^[-*]\\s*/, '')
                    .trim();
                const key = name.toLowerCase();
                if (name && !seen.has(key)) {
                    seen.add(key);
                    names.push(name);
                }
            });

            return names;
        }

        function renderPluginLinks() {
            setSelectOptions(pluginLinks, installedPlugins, '', installedPlugins.length
                ? 'Installed plugins (' + installedPlugins.length + ')...'
                : 'Run o.plugins to list plugins...');
            pluginLinks.disabled = installedPlugins.length === 0;
        }

        function tryParseJson(value) {
            if (typeof value !== 'string') {
                return null;
            }

            try {
                return JSON.parse(value);
            } catch (_error) {
                return null;
            }
        }

        function sanitizeChatColor(value) {
            const text = String(value || '').trim();
            if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(text)) {
                return text;
            }
            return '';
        }

        function toLocaleTimeFromSeconds(seconds, fallbackIso) {
            const parsed = Number(seconds);
            if (Number.isFinite(parsed) && parsed > 0) {
                return new Date(parsed * 1000).toLocaleTimeString();
            }
            return new Date(fallbackIso).toLocaleTimeString();
        }

        function buildChatTabMessageHtml(item) {
            const raw = item && item.message !== undefined && item.message !== null
                ? String(item.message)
                : '';
            const outer = tryParseJson(raw) || {};

            const embeddedRaw = typeof outer.message === 'string'
                ? outer.message
                : (typeof outer.Message === 'string' ? outer.Message : '');
            const payload = tryParseJson(embeddedRaw) || tryParseJson(raw) || {};

            const username = String(payload.Username || payload.username || '').trim() || 'Unknown';
            const userId = String(payload.UserId || payload.userId || '').trim() || 'N/A';
            const messageText = String(payload.Message || payload.message || embeddedRaw || raw).trim();
            const color = sanitizeChatColor(payload.Color || payload.color);
            const when = toLocaleTimeFromSeconds(payload.Time || payload.time, item.timestamp);

            const userNameHtml = color
                ? '<span style="color:' + escapeHtml(color) + '">' + escapeHtml(username) + '</span>'
                : '<span>' + escapeHtml(username) + '</span>';

            return '<li><span class="tag">[Chat]</span>' +
                '[' + escapeHtml(when) + '] ' +
                '<span class="chat-user-id">[' + escapeHtml(userId) + ']</span>' +
                userNameHtml + ': ' + escapeHtml(messageText) +
                '</li>';
        }

        function quoteForCommand(value) {
            return '"' + String(value).replaceAll('"', '\\"') + '"';
        }

        function insertCommandIntoPrompt(command) {
            const nextValue = String(command || '').trim();
            if (!nextValue) {
                return;
            }

            commandInput.value = nextValue;
            commandInput.focus();
            const end = commandInput.value.length;
            commandInput.setSelectionRange(end, end);
        }

        function normalizeGenericCommands(items) {
            const list = Array.isArray(items) ? items : [];
            const normalized = [];
            const seen = new Set();

            list.forEach((item) => {
                const value = String(item || '').trim();
                if (!value) {
                    return;
                }
                if (seen.has(value.toLowerCase())) {
                    return;
                }
                seen.add(value.toLowerCase());
                normalized.push(value);
            });

            return normalized;
        }

        async function loadGenericCommands() {
            try {
                const response = await fetch('/api/generic-commands');
                if (!response.ok) {
                    throw new Error('Failed to load generic commands');
                }
                const data = await response.json();
                const normalized = normalizeGenericCommands(data.commands);
                genericCommands = normalized.length > 0 ? normalized : ['env.time'];
            } catch (_error) {
                try {
                    const raw = localStorage.getItem(genericCommandsStorageKey);
                    genericCommands = normalizeGenericCommands(raw ? JSON.parse(raw) : ['env.time']);
                } catch (_storageError) {
                    genericCommands = ['env.time'];
                }
            }
            renderGenericCommands();
        }

        async function saveGenericCommands() {
            try {
                localStorage.setItem(genericCommandsStorageKey, JSON.stringify(genericCommands));
            } catch (_error) {
                // Ignore storage errors and keep in-memory list.
            }

            try {
                await fetch('/api/generic-commands', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ commands: genericCommands })
                });
            } catch (_error) {
                // Browser storage remains available if the server write fails.
            }
        }

        function renderGenericCommands() {
            if (genericCommands.length === 0) {
                genericCommandList.innerHTML = '<li><span class="generic-cmd">No commands saved</span></li>';
                return;
            }

            genericCommandList.innerHTML = genericCommands.map((command, index) => {
                const escaped = escapeHtml(command);
                return '<li>' +
                    '<span class="generic-cmd" title="' + escaped + '">' + escaped + '</span>' +
                    '<span class="generic-actions">' +
                        '<button type="button" class="generic-btn" data-action="use" data-index="' + index + '">Use</button>' +
                        '<button type="button" class="generic-btn" data-action="edit" data-index="' + index + '">Edit</button>' +
                        '<button type="button" class="generic-btn" data-action="delete" data-index="' + index + '">Delete</button>' +
                    '</span>' +
                '</li>';
            }).join('');
        }

        function addGenericCommand(value) {
            const command = String(value || '').trim();
            if (!command) {
                return;
            }

            genericCommands = normalizeGenericCommands([command, ...genericCommands]);
            saveGenericCommands();
            renderGenericCommands();
        }

        function addCommandToHistory(command) {
            const normalized = String(command || '').trim();
            if (!normalized) {
                return;
            }

            if (commandHistory.length > 0 && commandHistory[commandHistory.length - 1] === normalized) {
                return;
            }

            commandHistory.push(normalized);
            if (commandHistory.length > 200) {
                commandHistory.shift();
            }
        }

        function showHistoryCommand() {
            if (commandHistoryCursor === null) {
                commandInput.value = commandDraftBeforeHistory;
                return;
            }

            const next = commandHistory[commandHistoryCursor];
            commandInput.value = next || '';
            const end = commandInput.value.length;
            commandInput.setSelectionRange(end, end);
        }

        function setOxideError(message) {
            if (message) {
                oxideError.style.display = 'block';
                oxideError.textContent = message;
            } else {
                oxideError.style.display = 'none';
                oxideError.textContent = '';
            }
        }

        function setSelectOptions(select, options, selectedValue, placeholder) {
            const list = Array.isArray(options) ? options : [];
            const items = [];

            if (placeholder) {
                items.push({ value: '', label: placeholder });
            }

            list.forEach((item) => {
                if (typeof item === 'string') {
                    items.push({ value: item, label: item });
                } else {
                    items.push(item);
                }
            });

            select.innerHTML = items.map((item) => {
                const value = String(item.value);
                const label = String(item.label);
                const selected = value === String(selectedValue || '') ? ' selected' : '';
                return '<option value="' + escapeHtml(value) + '"' + selected + '>' + escapeHtml(label) + '</option>';
            }).join('');

            if (selectedValue && items.some((item) => String(item.value) === String(selectedValue))) {
                select.value = selectedValue;
            }
        }

        function setDatalistOptions(datalist, options) {
            const list = Array.isArray(options) ? options : [];

            datalist.innerHTML = list.map((item) => {
                if (typeof item === 'string') {
                    return '<option value="' + escapeHtml(item) + '"></option>';
                }

                const value = String(item.value);
                const label = String(item.label || item.value);
                return '<option value="' + escapeHtml(value) + '" label="' + escapeHtml(label) + '"></option>';
            }).join('');
        }

        async function postJson(url, payload) {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload || {})
            });

            const result = await response.json().catch(() => ({}));
            if (!response.ok) {
                throw new Error(result.error || 'Request failed');
            }

            return result;
        }

        function appendToCommandInput(value) {
            const part = String(value || '').trim();
            if (!part) {
                return;
            }

            const current = commandInput.value.trim();
            commandInput.value = current ? (current + ' ' + part) : part;
            commandInput.focus();
            const end = commandInput.value.length;
            commandInput.setSelectionRange(end, end);
        }

        async function copyPlayerValue(value) {
            const text = String(value || '').trim();
            if (!text) {
                return;
            }

            appendToCommandInput(text);

            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(text);
                    return;
                }

                const copyInput = document.createElement('textarea');
                copyInput.value = text;
                copyInput.style.position = 'fixed';
                copyInput.style.opacity = '0';
                document.body.appendChild(copyInput);
                copyInput.select();
                document.execCommand('copy');
                copyInput.remove();
            } catch (_error) {
                // The command input still receives the value if clipboard access is denied.
            }
        }

        async function refreshOxideCatalogUi(useRefreshEndpoint) {
            try {
                const data = useRefreshEndpoint
                    ? await postJson('/api/oxide/refresh', {})
                    : await fetch('/api/oxide').then((res) => res.json());

                if (!data || data.error) {
                    throw new Error(data && data.error ? data.error : 'Failed to load Oxide data');
                }

                oxideCache.groups = Array.isArray(data.groups) ? data.groups : [];
                oxideCache.permissions = Array.isArray(data.permissions) ? data.permissions : [];

                const updatedText = data.lastUpdate ? new Date(data.lastUpdate).toLocaleTimeString() : 'never';
                oxideMeta.textContent = 'Groups: ' + oxideCache.groups.length + ' | Permissions: ' + oxideCache.permissions.length + ' | Updated: ' + updatedText;
                setSelectOptions(oxidePermissionSelect, oxideCache.permissions, oxidePermissionSelect.value, 'Select privilege');
                setSelectOptions(oxideGroupSelect, oxideCache.groups, oxideGroupSelect.value, 'Select group');
                setOxideError(data.lastError || '');
            } catch (error) {
                setOxideError(error.message);
            }
        }

        function resolvePlayerName(row, columns) {
            if (!row || typeof row !== 'object') {
                return '';
            }

            const nameColumn = columns.find((column) => /name/i.test(column));
            if (nameColumn && row[nameColumn]) {
                return String(row[nameColumn]);
            }

            if (row.Name) {
                return String(row.Name);
            }

            for (const column of columns) {
                const value = row[column];
                if (value && !/^\d+$/.test(String(value))) {
                    return String(value);
                }
            }

            const firstColumn = columns[0];
            return firstColumn && row[firstColumn] ? String(row[firstColumn]) : 'Unknown';
        }

        function resolvePlayerId(row, columns) {
            if (!row || typeof row !== 'object') {
                return '';
            }

            const idColumn = columns.find((column) => /steam|user\s*id|player\s*id|^id$/i.test(column));
            if (idColumn && row[idColumn]) {
                return String(row[idColumn]);
            }

            for (const column of columns) {
                if (/id/i.test(column) && row[column]) {
                    return String(row[column]);
                }
            }

            return '';
        }

        async function refresh() {
            try {
                const response = await fetch('/api/rcon');
                if (!response.ok) {
                    throw new Error('Failed to fetch RCON data');
                }

                const data = await response.json();
                const connected = Boolean(data.connected);
                const serverName = data.serverName ? String(data.serverName).trim() : '';

                dot.classList.toggle('connected', connected);
                statusText.textContent = connected ? 'Connected' : 'Disconnected';
                sendButton.disabled = !connected;
                chatSendButton.disabled = !connected;
                serverTitle.textContent = serverName ? ('RCON Live Monitor: ' + serverName) : 'RCON Live Monitor';

                if (data.lastError) {
                    errorBox.style.display = 'block';
                    errorBox.textContent = data.lastError;
                } else {
                    errorBox.style.display = 'none';
                    errorBox.textContent = '';
                }

                const nearBottom = messagesList.scrollTop + messagesList.clientHeight >= messagesList.scrollHeight - 20;
                const messages = data.messages || [];
                const serverMessages = data.serverMessages || [];
                const plugins = Array.isArray(data.plugins) ? data.plugins : [];
                if (plugins.length > 0 && plugins.join('\\n') !== installedPlugins.join('\\n')) {
                    installedPlugins = plugins;
                    renderPluginLinks();
                }
                const tabs = ['All', 'Chat'];

                if (!tabs.includes(selectedType)) {
                    selectedType = 'All';
                }

                tabsContainer.innerHTML = tabs.map((type) => {
                    const activeClass = type === selectedType ? 'active' : '';
                    return '<button type="button" class="tab ' + activeClass + '" data-type="' + escapeHtml(type) + '">' +
                        escapeHtml(type) + '</button>';
                }).join('');

                const filteredMessages = messages.filter((item) => {
                    const isChatMessage = (item.type || 'Message') === 'Chat';
                    return selectedType === 'Chat' ? isChatMessage : !isChatMessage;
                });

                const visibleMessages = filteredMessages.filter((item) => {
                    const text = item && item.message !== undefined && item.message !== null
                        ? String(item.message).trim()
                        : '';
                    return text.length > 0;
                });

                const players = Array.isArray(data.players) ? data.players : [];
                const playerColumns = Array.isArray(data.playerColumns) ? data.playerColumns : [];
                const onlineCount = Number.isFinite(data.playerOnlineCount) ? data.playerOnlineCount : null;
                const updatedAt = data.lastPlayerUpdate
                    ? new Date(data.lastPlayerUpdate).toLocaleTimeString()
                    : 'never';
                const sleeperPlayers = Array.isArray(data.sleeperPlayers) ? data.sleeperPlayers : [];
                const sleeperCount = Number.isFinite(data.sleeperPlayerCount) ? data.sleeperPlayerCount : sleeperPlayers.length;
                const sleeperUpdatedAt = data.lastSleeperUpdate
                    ? new Date(data.lastSleeperUpdate).toLocaleTimeString()
                    : 'never';

                latestPlayers = players.map((player) => {
                    const name = resolvePlayerName(player, playerColumns);
                    const id = resolvePlayerId(player, playerColumns);
                    const target = player && player._target ? String(player._target) : name;
                    return { name, id, target };
                });

                if (onlineCount === null) {
                    playersMeta.textContent = 'listed ' + players.length + ' | updated ' + updatedAt;
                } else {
                    playersMeta.textContent = onlineCount + ' online | listed ' + players.length + ' | updated ' + updatedAt;
                }

                const currentPlayerCount = onlineCount === null ? players.length : onlineCount;
                if (lastKnownPlayerCount !== null && currentPlayerCount !== lastKnownPlayerCount) {
                    triggerScreenFlash('grey');
                }
                lastKnownPlayerCount = currentPlayerCount;

                const newServerMessages = getNewServerMessages(serverMessages);
                newServerMessages.forEach((item) => {
                    const text = String(item && item.message ? item.message : '');
                    if (/^o\.plugins\s*=>/i.test(text)) {
                        const parsed = parsePluginNames(text.replace(/^o\.plugins\s*=>\s*/i, ''));
                        if (parsed.length > 0) {
                            installedPlugins = parsed;
                            renderPluginLinks();
                        }
                        awaitingPluginList = false;
                    } else if (awaitingPluginList && String(item && item.type ? item.type : '') !== 'Command') {
                        const parsed = parsePluginNames(text);
                        if (parsed.length > 0) {
                            installedPlugins = parsed;
                            renderPluginLinks();
                            awaitingPluginList = false;
                        }
                    }
                });
                const hasDeathEvent = newServerMessages.some((item) => {
                    const type = String(item && item.type ? item.type : '');
                    if (type === 'CommandResponse') {
                        return false;
                    }
                    return isDeathMessage(item && item.message ? item.message : '');
                });
                if (hasDeathEvent) {
                    triggerScreenFlash('red');
                }

                playersList.innerHTML = players.length
                    ? players.map((player) => {
                        const displayName = resolvePlayerName(player, playerColumns);
                        const displayId = resolvePlayerId(player, playerColumns);
                        const target = player && player._target ? String(player._target) : displayName;
                        const escapedName = escapeHtml(displayName);
                        const escapedId = escapeHtml(displayId);
                        const escapedTarget = escapeHtml(target);
                        const hasSteamProfile = /^\\d{17}$/.test(displayId);

                        return '<li>' +
                            '<div class="player-main">' +
                                '<button type="button" class="player-name player-copy" data-copy-player="' + escapedName + '" title="Copy name and add to command">' + escapedName + '</button>' +
                                (escapedId
                                    ? (hasSteamProfile
                                        ? '<a class="player-id player-copy" data-copy-player="' + escapedId + '" href="https://steamcommunity.com/profiles/' + escapedId + '/" target="_blank" rel="noopener noreferrer" title="Open Steam profile, copy ID, and add to command">' + escapedId + '</a>'
                                        : '<button type="button" class="player-id player-copy" data-copy-player="' + escapedId + '" title="Copy ID and add to command">' + escapedId + '</button>')
                                    : '<span class="player-id">N/A</span>') +
                            '</div>' +
                            '<span class="player-actions">' +
                                '<button type="button" class="player-action" data-action="kick" data-player="' + escapedTarget + '">Kick</button>' +
                                '<button type="button" class="player-action ban" data-action="ban" data-player="' + escapedTarget + '">Ban</button>' +
                                '<button type="button" class="player-action" data-action="disconnect" data-player="' + escapedTarget + '">Disconnect</button>' +
                            '</span>' +
                        '</li>';
                    }).join('')
                    : '<li class="players-empty">No players online</li>';

                sleepersMeta.textContent = sleeperCount + ' sleepers | listed ' + sleeperPlayers.length + ' | updated ' + sleeperUpdatedAt;

                sleepersList.innerHTML = sleeperPlayers.length
                    ? sleeperPlayers.map((player) => {
                        const displayName = String(player && player.name ? player.name : 'Unknown');
                        const displayId = String(player && player.id ? player.id : 'N/A');
                        const escapedName = escapeHtml(displayName);
                        const escapedId = escapeHtml(displayId);
                        const hasSteamProfile = /^\\d{17}$/.test(displayId);

                        return '<li>' +
                            '<button type="button" class="sleeper-name player-copy" data-copy-player="' + escapedName + '" title="Copy name and add to command">' + escapedName + '</button>' +
                            (hasSteamProfile
                                ? '<a class="sleeper-id player-copy" data-copy-player="' + escapedId + '" href="https://steamcommunity.com/profiles/' + escapedId + '/" target="_blank" rel="noopener noreferrer" title="Open Steam profile, copy ID, and add to command">' + escapedId + '</a>'
                                : '<button type="button" class="sleeper-id player-copy" data-copy-player="' + escapedId + '" title="Copy ID and add to command">' + escapedId + '</button>') +
                        '</li>';
                    }).join('')
                    : '<li class="players-empty">No sleeper players</li>';

                messagesList.innerHTML = visibleMessages.map((item) => {
                    if (selectedType === 'Chat') {
                        return buildChatTabMessageHtml(item);
                    }

                    const when = new Date(item.timestamp).toLocaleTimeString();
                    return '<li><span class="tag">[' + escapeHtml(item.type) + ']</span>' +
                        '[' + escapeHtml(when) + '] ' + escapeHtml(item.message) + '</li>';
                }).join('');

                if (nearBottom) {
                    messagesList.scrollTop = messagesList.scrollHeight;
                }
            } catch (error) {
                errorBox.style.display = 'block';
                errorBox.textContent = error.message;
            }
        }

        tabsContainer.addEventListener('click', (event) => {
            const target = event.target.closest('[data-type]');
            if (!target) {
                return;
            }

            selectedType = target.getAttribute('data-type') || 'All';
            refresh();
        });

        playersList.addEventListener('click', async (event) => {
            const copyTarget = event.target.closest('[data-copy-player]');
            if (copyTarget) {
                await copyPlayerValue(copyTarget.getAttribute('data-copy-player'));
                return;
            }

            const button = event.target.closest('[data-action][data-player]');
            if (!button) {
                return;
            }

            const action = button.getAttribute('data-action');
            const player = button.getAttribute('data-player');
            if (!action || !player) {
                return;
            }

            const command = action + ' ' + quoteForCommand(player);
            const previousText = button.textContent;
            button.disabled = true;
            button.textContent = '...';

            try {
                await sendCommand(command);
                await refresh();
            } catch (error) {
                errorBox.style.display = 'block';
                errorBox.textContent = error.message;
            } finally {
                button.disabled = false;
                button.textContent = previousText;
            }
        });

        sleepersList.addEventListener('click', async (event) => {
            const copyTarget = event.target.closest('[data-copy-player]');
            if (!copyTarget) {
                return;
            }

            await copyPlayerValue(copyTarget.getAttribute('data-copy-player'));
        });

        genericCommandAdd.addEventListener('click', () => {
            const command = genericCommandNew.value.trim();
            if (!command) {
                return;
            }

            addGenericCommand(command);
            genericCommandNew.value = '';
        });

        genericCommandNew.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter') {
                return;
            }
            event.preventDefault();
            genericCommandAdd.click();
        });

        genericCommandList.addEventListener('click', (event) => {
            const button = event.target.closest('[data-action][data-index]');
            if (!button) {
                return;
            }

            const action = button.getAttribute('data-action');
            const index = Number(button.getAttribute('data-index'));
            const current = genericCommands[index];
            if (!current) {
                return;
            }

            if (action === 'use') {
                insertCommandIntoPrompt(current);
                return;
            }

            if (action === 'edit') {
                const next = window.prompt('Edit command', current);
                if (next === null) {
                    return;
                }

                const value = String(next).trim();
                if (!value) {
                    return;
                }

                genericCommands[index] = value;
                genericCommands = normalizeGenericCommands(genericCommands);
                saveGenericCommands();
                renderGenericCommands();
                return;
            }

            if (action === 'delete') {
                genericCommands.splice(index, 1);
                genericCommands = normalizeGenericCommands(genericCommands);
                saveGenericCommands();
                renderGenericCommands();
            }
        });

        async function sendCommand(command) {
            const response = await fetch('/api/rcon/command', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ command })
            });

            const result = await response.json().catch(() => ({}));
            if (!response.ok) {
                throw new Error(result.error || 'Failed to send command');
            }
        }

        oxideRefresh.addEventListener('click', async () => {
            oxideRefresh.disabled = true;
            try {
                await refreshOxideCatalogUi(true);
            } finally {
                oxideRefresh.disabled = false;
            }
        });

        oxideCommandAppend.addEventListener('click', () => {
            appendToCommandInput(oxideCommandSelect.value);
        });

        oxidePermissionAppend.addEventListener('click', () => {
            appendToCommandInput(oxidePermissionSelect.value);
        });

        oxideGroupAppend.addEventListener('click', () => {
            appendToCommandInput(oxideGroupSelect.value);
        });

        resourceLinks.addEventListener('change', () => {
            const url = resourceLinks.value;
            if (url) {
                window.open(url, '_blank', 'noopener,noreferrer');
                resourceLinks.value = '';
            }
        });

        pluginLinks.addEventListener('change', () => {
            const pluginName = pluginLinks.value;
            if (pluginName) {
                const url = 'https://umod.org/plugins?query=' + encodeURIComponent(pluginName) + '&page=1&sort=downloads&sortdir=desc';
                window.open(url, '_blank', 'noopener,noreferrer');
                pluginLinks.value = '';
            }
        });

        clearButton.addEventListener('click', () => {
            commandInput.value = '';
            commandHistoryCursor = null;
            commandDraftBeforeHistory = '';
            commandInput.focus();
        });

        commandForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            const command = commandInput.value.trim();
            if (!command) {
                return;
            }

            const previousButtonText = sendButton.textContent;
            sendButton.disabled = true;
            sendButton.textContent = 'Sending...';

            try {
                await sendCommand(command);
                if (/^o\.plugins(?:\s|$)/i.test(command)) {
                    awaitingPluginList = true;
                }
                addCommandToHistory(command);
                commandInput.value = '';
                commandHistoryCursor = null;
                commandDraftBeforeHistory = '';
                await refresh();
            } catch (error) {
                errorBox.style.display = 'block';
                errorBox.textContent = error.message;
            } finally {
                sendButton.textContent = previousButtonText;
            }
        });

        chatForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            const chatText = chatInput.value.trim();
            if (!chatText) {
                return;
            }

            const command = 'global.say ' + quoteForCommand(chatText);
            const previousButtonText = chatSendButton.textContent;
            chatSendButton.disabled = true;
            chatSendButton.textContent = 'Sending...';

            try {
                await sendCommand(command);
                chatInput.value = '';
                await refresh();
            } catch (error) {
                errorBox.style.display = 'block';
                errorBox.textContent = error.message;
            } finally {
                chatSendButton.textContent = previousButtonText;
            }
        });

        commandInput.addEventListener('keydown', (event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
                return;
            }

            if (commandHistory.length === 0) {
                return;
            }

            event.preventDefault();

            if (event.key === 'ArrowUp') {
                if (commandHistoryCursor === null) {
                    commandDraftBeforeHistory = commandInput.value;
                    commandHistoryCursor = commandHistory.length - 1;
                } else if (commandHistoryCursor > 0) {
                    commandHistoryCursor -= 1;
                }
                showHistoryCommand();
                return;
            }

            if (commandHistoryCursor === null) {
                return;
            }

            if (commandHistoryCursor < commandHistory.length - 1) {
                commandHistoryCursor += 1;
                showHistoryCommand();
                return;
            }

            commandHistoryCursor = null;
            showHistoryCommand();
        });

        loadGenericCommands();
        renderPluginLinks();
        refresh();
        refreshOxideCatalogUi(false);
        setInterval(refresh, 2000);
        setInterval(() => refreshOxideCatalogUi(false), 10000);
    </script>
</body>
</html>`);
});

app.listen(webPort, () => {
    console.log(`Web dashboard running at http://localhost:${webPort}`);
});

setInterval(requestPlayerList, playerListPollMs);
setInterval(() => {
    refreshSleeperPlayers();
}, sleeperListPollMs);

rcon.connect(rconPassword);