"""Records the TCP data on this machine's loopback interface, for tests/integration/residency.test.ts.

usage: capture.py <directory>     (needs root: Node has no raw sockets, and Python is on every runner)

Writes each direction of each connection to <directory>/<source port>-<destination port>, in the
order sent, and prints "ready" when it listens. Stops on SIGTERM or when its input closes.
"""

import os
import select
import socket
import struct
import sys

directory = sys.argv[1]
ETH_P_ALL = 3
SO_RCVBUFFORCE = 33  # not in the socket module
IPV4, TCP = 0x0800, 6
LOOPBACK_HEADER = 14

packets = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
packets.setsockopt(socket.SOL_SOCKET, SO_RCVBUFFORCE, 64 * 1024 * 1024)
packets.bind(("lo", 0))
next_sequence = {}
print("ready", flush=True)

while True:
    readable, _, _ = select.select([packets, sys.stdin], [], [])
    if sys.stdin in readable and not sys.stdin.buffer.read1(1):
        break
    if packets not in readable:
        continue
    data, (_, protocol, kind, *_) = packets.recvfrom(1 << 17)
    if protocol != IPV4 or kind == socket.PACKET_OUTGOING or data[LOOPBACK_HEADER + 9] != TCP:
        continue  # loopback shows every packet twice, once as outgoing
    ip = data[LOOPBACK_HEADER:]
    header = (ip[0] & 0x0F) * 4
    total = struct.unpack("!H", ip[2:4])[0] or len(ip)
    source, destination, sequence = struct.unpack("!HHI", ip[header : header + 8])
    payload = ip[header + (ip[header + 12] >> 4) * 4 : total]
    if not payload:
        continue
    name = f"{source}-{destination}"
    if next_sequence.get(name) == sequence + len(payload):
        continue  # sent again
    next_sequence[name] = sequence + len(payload)
    with open(os.path.join(directory, name), "ab") as file:
        file.write(payload)
