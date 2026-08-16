# myRcon

A lightweight Python client for the [Valve Source Engine RCON protocol](https://developer.valvesoftware.com/wiki/Source_RCON_Protocol), compatible with any game server that implements the protocol (Counter-Strike, Team Fortress 2, Rust, and more).

## Features

- Pure Python 3, no third-party dependencies
- Synchronous TCP connection with configurable timeout
- Transparent reassembly of multi-packet responses
- Thread-safe (one lock per client instance)
- Context-manager support

## Quick start

```python
from rcon import RconClient, RconAuthError

with RconClient("192.168.1.100", 27015) as rcon:
    rcon.authenticate("my_rcon_password")
    print(rcon.send_command("status"))
```

Or without the context manager:

```python
from rcon import RconClient

rcon = RconClient("192.168.1.100", 27015, timeout=10.0)
rcon.connect()
try:
    rcon.authenticate("my_rcon_password")
    response = rcon.send_command("say Hello from Python!")
    print(response)
finally:
    rcon.disconnect()
```

## API

### `RconClient(host, port, timeout=10.0)`

Create a new client. Does **not** open a connection until `connect()` is called.

| Parameter | Type    | Description                    |
|-----------|---------|--------------------------------|
| `host`    | `str`   | Server hostname or IP address  |
| `port`    | `int`   | RCON port (e.g. `27015`)       |
| `timeout` | `float` | Socket timeout in seconds      |

### Methods

| Method                        | Description                                                  |
|-------------------------------|--------------------------------------------------------------|
| `connect()`                   | Open the TCP connection                                      |
| `disconnect()`                | Close the TCP connection                                     |
| `authenticate(password)`      | Authenticate; raises `RconAuthError` on wrong password       |
| `send_command(command) → str` | Execute a command and return the server's response           |

### Exceptions

| Exception       | When raised                                  |
|-----------------|----------------------------------------------|
| `RconError`     | Base class; also raised for connection issues |
| `RconAuthError` | Subclass of `RconError`; wrong password       |

## Running the tests

```bash
python3 -m unittest discover -s tests -v
```

## License

MIT