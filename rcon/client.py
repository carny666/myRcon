"""
Valve Source Engine RCON protocol client.

Protocol reference:
  https://developer.valvesoftware.com/wiki/Source_RCON_Protocol
"""

import socket
import struct
import threading
from typing import Optional

# Packet types
# Note: SERVERDATA_AUTH_RESPONSE and SERVERDATA_EXECCOMMAND intentionally share
# the value 2 per the Valve RCON protocol spec.  Authentication code must
# therefore distinguish packets by request ID in addition to packet type.
_SERVERDATA_AUTH = 3
_SERVERDATA_AUTH_RESPONSE = 2  # same wire value as EXECCOMMAND
_SERVERDATA_EXECCOMMAND = 2
_SERVERDATA_RESPONSE_VALUE = 0

# Sentinel request ID used to detect end-of-multi-packet responses.
# This value must never be returned by _next_id(); see that method.
_TERMINATOR_ID = 0x7FFFFFFF
# A failed auth response always carries request ID -1 (0xFFFFFFFF unsigned)
_AUTH_FAILED_ID = -1

_HEADER_SIZE = 12  # 4 (size) + 4 (id) + 4 (type)
_EMPTY_BODY = b"\x00\x00"  # two null terminators that end every packet
# Maximum packet payload size.  The spec says 4096; allow a generous headroom
# for servers that send large responses (e.g. detailed status output).
_MAX_PACKET_SIZE = 65536


class RconError(Exception):
    """Base class for RCON errors."""


class RconAuthError(RconError):
    """Raised when authentication fails."""


def _encode_packet(request_id: int, packet_type: int, body: str) -> bytes:
    """Encode a single RCON packet."""
    body_bytes = body.encode("utf-8") + _EMPTY_BODY
    # size field covers id + type + body (not itself)
    size = 4 + 4 + len(body_bytes)
    return struct.pack("<iii", size, request_id, packet_type) + body_bytes


def _decode_packet(data: bytes) -> tuple[int, int, str]:
    """Decode a raw RCON packet (without the leading 4-byte size field).

    Returns (request_id, packet_type, body).
    """
    request_id, packet_type = struct.unpack("<ii", data[:8])
    body = data[8:].rstrip(b"\x00").decode("utf-8", errors="replace")
    return request_id, packet_type, body


class RconClient:
    """A simple, thread-safe Valve RCON client.

    Example usage::

        with RconClient("127.0.0.1", 27015) as rcon:
            rcon.authenticate("my_password")
            response = rcon.send_command("status")
            print(response)
    """

    def __init__(
        self,
        host: str,
        port: int,
        timeout: float = 10.0,
    ) -> None:
        self.host = host
        self.port = port
        self.timeout = timeout
        self._sock: Optional[socket.socket] = None
        self._lock = threading.Lock()
        self._request_id = 0

    # ------------------------------------------------------------------
    # Connection management
    # ------------------------------------------------------------------

    def connect(self) -> None:
        """Open a TCP connection to the game server."""
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect((self.host, self.port))
        self._sock = sock

    def disconnect(self) -> None:
        """Close the connection."""
        if self._sock is not None:
            try:
                self._sock.close()
            finally:
                self._sock = None

    def __enter__(self) -> "RconClient":
        self.connect()
        return self

    def __exit__(self, *_: object) -> None:
        self.disconnect()

    # ------------------------------------------------------------------
    # Authentication
    # ------------------------------------------------------------------

    def authenticate(self, password: str) -> None:
        """Authenticate with the server.

        Raises:
            RconAuthError: if the password is rejected.
            RconError: if the connection is not established.
        """
        if self._sock is None:
            raise RconError("Not connected. Call connect() first.")

        with self._lock:
            req_id = self._next_id()
            self._send_packet(req_id, _SERVERDATA_AUTH, password)
            # The server sends an empty SERVERDATA_RESPONSE_VALUE first,
            # then a SERVERDATA_AUTH_RESPONSE.  Because the two packet-type
            # constants share the same wire value (2), we identify the auth
            # response by request ID rather than type alone.
            while True:
                resp_id, resp_type, _ = self._recv_packet()
                if resp_id == _AUTH_FAILED_ID:
                    raise RconAuthError("Authentication failed: wrong password.")
                if resp_type == _SERVERDATA_AUTH_RESPONSE and resp_id == req_id:
                    return  # authenticated successfully

    # ------------------------------------------------------------------
    # Command execution
    # ------------------------------------------------------------------

    def send_command(self, command: str) -> str:
        """Send an RCON command and return the server's response.

        For large responses the server may send multiple packets; this
        method reassembles them transparently by sending a sentinel
        packet and reading until the sentinel's echo is received.

        Raises:
            RconError: if the connection is not established.
        """
        if self._sock is None:
            raise RconError("Not connected. Call connect() first.")

        with self._lock:
            req_id = self._next_id()
            self._send_packet(req_id, _SERVERDATA_EXECCOMMAND, command)
            # Send a trailing empty command; its response marks the end
            # of the previous command's output.
            self._send_packet(_TERMINATOR_ID, _SERVERDATA_EXECCOMMAND, "")

            parts: list[str] = []
            while True:
                resp_id, _resp_type, body = self._recv_packet()
                if resp_id == _TERMINATOR_ID:
                    break
                if resp_id == req_id:
                    parts.append(body)

        return "".join(parts)

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _next_id(self) -> int:
        # Cycle through 1 .. 0x7FFFFFFE, skipping _TERMINATOR_ID (0x7FFFFFFF).
        nxt = (self._request_id % (0x7FFFFFFF - 1)) + 1
        self._request_id = nxt
        return nxt

    def _send_packet(self, request_id: int, packet_type: int, body: str) -> None:
        assert self._sock is not None
        data = _encode_packet(request_id, packet_type, body)
        self._sock.sendall(data)

    def _recv_packet(self) -> tuple[int, int, str]:
        assert self._sock is not None
        # Read 4-byte little-endian size
        size_data = self._recvall(4)
        size = struct.unpack("<i", size_data)[0]
        if size < 10 or size > _MAX_PACKET_SIZE:
            raise RconError(f"Invalid packet size: {size}")
        payload = self._recvall(size)
        return _decode_packet(payload)

    def _recvall(self, length: int) -> bytes:
        assert self._sock is not None
        buf = b""
        while len(buf) < length:
            chunk = self._sock.recv(length - len(buf))
            if not chunk:
                raise RconError("Connection closed by server.")
            buf += chunk
        return buf
