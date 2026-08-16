# myRcon

myRcon is a Node.js web dashboard for administering a Rust server over WebRCON. It displays server and player state, sends console commands, and provides Oxide/uMod group and permission controls.

## Requirements

- Node.js 18 or newer (Node.js 20 or 22 LTS recommended)
- npm 9 or newer
- PM2 installed for the deployment user (`npm install --global pm2`)
- A Rust Dedicated Server reachable from the app host
- Rust WebRCON enabled with a strong password

The app makes an outbound WebSocket connection to the Rust RCON port and serves its dashboard on `PORT` (default `3000`). Do not expose the RCON port publicly; restrict it to the app host with a firewall whenever possible.

## Development

Install dependencies and create a local configuration:

```bash
npm ci
cp config.example.json config.json
```

Set the Rust host, WebRCON port, and password in `config.json`, then run:

```bash
npm start
```

Open `http://localhost:3000`. `config.json` is ignored by Git because it contains the RCON password. Any setting in that file can be overridden by its corresponding environment variable listed in `deploy.env.example`.

## Rust Server

Enable WebRCON in the Rust server startup command. The relevant arguments are:

```bash
+rcon.web 1 +rcon.ip 0.0.0.0 +rcon.port 28016 +rcon.password "replace-with-a-strong-password"
```

Use the same port and password for `RCON_PORT` and `RCON_PASSWORD`. Set `RCON_HOST` to the DNS name or IP address reachable from the myRcon host. Firewall TCP port `28016` so only trusted administration hosts can connect.

Oxide/uMod is optional. Its dashboard features use commands such as `o.show`, `o.grant`, and `o.usergroup`; those controls require Oxide/uMod to be installed on the Rust server.

## Bash Deployment

Create the private deployment environment:

```bash
cp deploy.env.example deploy.env
chmod 600 deploy.env
```

Edit `deploy.env` with the Rust server details. By default, deployment copies the application to `/var/www/api/myRcon` and runs it as the PM2 process `myRcon`. Set `FTP_DEPLOY=true` to upload through FTP instead; this requires `curl`.

```bash
./scripts/deploy.sh
```

`deploy.sh` loads the environment and includes the application files, favicon, and private deployment environment. Local mode installs locked production dependencies in `DEPLOY_TARGET` and restarts `PM2_APP_NAME`. FTP mode uploads those files to `FTP_REMOTE_DIR` and leaves process startup to the remote host.

Configuration options for the scripts:

- `MYRCON_ENV_FILE=/path/to/environment` selects a different environment file.
- `DEPLOY_TARGET=/var/www/api/myRcon` sets the absolute deployment directory in `deploy.env`.
- `PM2_APP_NAME=myRcon` sets the PM2 process name in `deploy.env`.
- `DEPLOY_URL=http://localhost:3000` sets the browser URL opened after deployment.
- `FTP_DEPLOY=true` enables FTP deployment using `FTP_HOST`, `FTP_PORT`, `FTP_USER`, and `FTP_PASSWORD`.
- `FTP_ACTIVE=true` uses active FTP when the server's passive data ports are unavailable.
- `FTP_LOCAL_DIR=/path/to/myRcon` optionally selects an upload source; the project directory is used by default.
- `FTP_REMOTE_DIR=/var/www/api/myRcon` sets the destination path visible to the FTP account.
- `MYRCON_INSTALL_ONLY=1 ./scripts/deploy.sh` copies and installs without changing PM2.
- `pm2 logs myRcon` displays deployed application logs.

Keep `deploy.env` outside source control and readable only by the deployment account. Run `pm2 startup` once if the PM2 process list should return automatically after a reboot; follow the command it prints for the deployment account.

## Configuration

The main variables are:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Dashboard HTTP port |
| `RCON_HOST` | none for deployment | Rust server DNS name or IP |
| `RCON_PORT` | `28016` | Rust WebRCON TCP port |
| `RCON_PASSWORD` | required | Rust WebRCON password |
| `RCON_SERVER_STATUS_COMMAND` | `global.status` | Server status command |
| `RCON_PLAYERLIST_COMMAND` | `players` | Online player command |
| `RCON_PLAYERLIST_POLL_MS` | `10000` | Player refresh interval |
| `RCON_SLEEPERLIST_COMMAND` | `global.sleepingusers` | Sleeping player command |
| `OXIDE_REFRESH_MS` | `60000` | Oxide catalog refresh interval |
| `CONFIG_PATH` | `./config.json` | Optional JSON configuration path |
| `GENERIC_COMMANDS_PATH` | `./generic-commands.json` | Saved generic command path |

See `deploy.env.example` and `config.example.json` for the complete set.