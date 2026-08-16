"""Unit tests for the RCON client using mock sockets."""

import struct
import unittest
from unittest.mock import MagicMock, patch, call

from rcon.client import (
    RconClient,
    RconAuthError,
    RconError,
    _encode_packet,
    _decode_packet,
    _SERVERDATA_AUTH,
    _SERVERDATA_AUTH_RESPONSE,
    _SERVERDATA_EXECCOMMAND,
    _SERVERDATA_RESPONSE_VALUE,
    _TERMINATOR_ID,
)


def _make_raw_packet(request_id: int, packet_type: int, body: str = "") -> bytes:
    """Build a complete on-wire RCON packet (size field included)."""
    body_bytes = body.encode("utf-8") + b"\x00\x00"
    size = 4 + 4 + len(body_bytes)
    return struct.pack("<iii", size, request_id, packet_type) + body_bytes


class TestPacketEncoding(unittest.TestCase):
    def test_encode_decode_roundtrip(self):
        raw = _encode_packet(1, _SERVERDATA_EXECCOMMAND, "status")
        # Strip the leading 4-byte size field before decoding
        req_id, ptype, body = _decode_packet(raw[4:])
        self.assertEqual(req_id, 1)
        self.assertEqual(ptype, _SERVERDATA_EXECCOMMAND)
        self.assertEqual(body, "status")

    def test_empty_body(self):
        raw = _encode_packet(42, _SERVERDATA_RESPONSE_VALUE, "")
        req_id, ptype, body = _decode_packet(raw[4:])
        self.assertEqual(body, "")

    def test_unicode_body(self):
        raw = _encode_packet(1, _SERVERDATA_EXECCOMMAND, "héllo")
        _, _, body = _decode_packet(raw[4:])
        self.assertEqual(body, "héllo")


class _MockSocket:
    """Helper that feeds pre-built response bytes when recv() is called."""

    def __init__(self, response_data: bytes):
        self._data = response_data
        self._pos = 0
        self.sent: list[bytes] = []

    def connect(self, addr):
        pass

    def settimeout(self, t):
        pass

    def sendall(self, data: bytes):
        self.sent.append(data)

    def recv(self, n: int) -> bytes:
        chunk = self._data[self._pos : self._pos + n]
        self._pos += n
        return chunk

    def close(self):
        pass


class TestRconClientAuthentication(unittest.TestCase):
    def _make_client_with_socket(self, mock_sock):
        client = RconClient("127.0.0.1", 27015)
        client._sock = mock_sock
        return client

    def test_successful_auth(self):
        # Server sends empty RESPONSE_VALUE then AUTH_RESPONSE with same id
        resp1 = _make_raw_packet(1, _SERVERDATA_RESPONSE_VALUE, "")
        resp2 = _make_raw_packet(1, _SERVERDATA_AUTH_RESPONSE, "")
        mock_sock = _MockSocket(resp1 + resp2)
        client = self._make_client_with_socket(mock_sock)
        client._request_id = 0  # so next id will be 1
        # Should not raise
        client.authenticate("correct_password")

    def test_failed_auth(self):
        # Server sends AUTH_RESPONSE with id -1
        resp = _make_raw_packet(-1, _SERVERDATA_AUTH_RESPONSE, "")
        mock_sock = _MockSocket(resp)
        client = self._make_client_with_socket(mock_sock)
        with self.assertRaises(RconAuthError):
            client.authenticate("wrong_password")

    def test_auth_not_connected(self):
        client = RconClient("127.0.0.1", 27015)
        with self.assertRaises(RconError):
            client.authenticate("pwd")


class TestRconClientSendCommand(unittest.TestCase):
    def _make_client_with_socket(self, mock_sock, req_id_start=0):
        client = RconClient("127.0.0.1", 27015)
        client._sock = mock_sock
        client._request_id = req_id_start
        return client

    def test_single_packet_response(self):
        # Command packet id=1, terminator id=999
        resp_cmd = _make_raw_packet(1, _SERVERDATA_RESPONSE_VALUE, "hello")
        resp_term = _make_raw_packet(_TERMINATOR_ID, _SERVERDATA_RESPONSE_VALUE, "")
        mock_sock = _MockSocket(resp_cmd + resp_term)
        client = self._make_client_with_socket(mock_sock)
        result = client.send_command("echo hello")
        self.assertEqual(result, "hello")

    def test_multi_packet_response(self):
        resp1 = _make_raw_packet(1, _SERVERDATA_RESPONSE_VALUE, "part1")
        resp2 = _make_raw_packet(1, _SERVERDATA_RESPONSE_VALUE, "part2")
        resp_term = _make_raw_packet(_TERMINATOR_ID, _SERVERDATA_RESPONSE_VALUE, "")
        mock_sock = _MockSocket(resp1 + resp2 + resp_term)
        client = self._make_client_with_socket(mock_sock)
        result = client.send_command("status")
        self.assertEqual(result, "part1part2")

    def test_send_command_not_connected(self):
        client = RconClient("127.0.0.1", 27015)
        with self.assertRaises(RconError):
            client.send_command("status")


class TestRconClientConnectionManagement(unittest.TestCase):
    @patch("socket.socket")
    def test_connect_creates_socket(self, mock_socket_cls):
        mock_sock = MagicMock()
        mock_socket_cls.return_value = mock_sock
        client = RconClient("127.0.0.1", 27015, timeout=5.0)
        client.connect()
        mock_sock.settimeout.assert_called_once_with(5.0)
        mock_sock.connect.assert_called_once_with(("127.0.0.1", 27015))

    @patch("socket.socket")
    def test_disconnect_closes_socket(self, mock_socket_cls):
        mock_sock = MagicMock()
        mock_socket_cls.return_value = mock_sock
        client = RconClient("127.0.0.1", 27015)
        client.connect()
        client.disconnect()
        mock_sock.close.assert_called_once()
        self.assertIsNone(client._sock)

    @patch("socket.socket")
    def test_context_manager(self, mock_socket_cls):
        mock_sock = MagicMock()
        mock_socket_cls.return_value = mock_sock
        with RconClient("127.0.0.1", 27015) as client:
            self.assertIsNotNone(client._sock)
        mock_sock.close.assert_called_once()

    def test_disconnect_when_not_connected_is_safe(self):
        client = RconClient("127.0.0.1", 27015)
        client.disconnect()  # should not raise


class TestConnectionClosed(unittest.TestCase):
    def test_recv_raises_on_empty_data(self):
        mock_sock = _MockSocket(b"")  # returns empty bytes immediately
        client = RconClient("127.0.0.1", 27015)
        client._sock = mock_sock
        with self.assertRaises(RconError):
            client._recvall(4)


if __name__ == "__main__":
    unittest.main()
