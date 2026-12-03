"""ChangeViewer 내장 패킷 송수신기: 루프백 서버(127.0.0.1)와 실제 TCP/Protobuf 패킷을 주고받는다."""
import base64
import binascii
from collections import deque
import socket
import struct
import threading
import time

import cv_protocol

HEADER = struct.Struct("<HH")
MAX_BODY_BYTES = 1020
MAX_LOG_ENTRIES = 500
ALLOWED_HOSTS = {"127.0.0.1", "localhost"}

_VARINT_TYPES = {"int32", "int64", "uint32", "uint64", "sint32", "sint64", "bool"}
_FIXED64_TYPES = {"fixed64", "sfixed64", "double"}
_FIXED32_TYPES = {"fixed32", "sfixed32", "float"}


class PacketError(ValueError):
    pass


# ---------------------------------------------------------------- 동적 Protobuf 인코더/디코더 (표준 라이브러리 전용)

def _encode_varint(value):
    if value < 0:
        value &= (1 << 64) - 1
    out = bytearray()
    while True:
        b = value & 0x7F
        value >>= 7
        if value:
            out.append(b | 0x80)
        else:
            out.append(b)
            break
    return bytes(out)


def _decode_varint(data, pos):
    result = 0
    shift = 0
    end = len(data)
    while pos < end and shift < 70:
        b = data[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7
    raise PacketError("잘못된 varint 인코딩입니다.")


def _zigzag_encode(n):
    return (n << 1) ^ (n >> 63)


def _zigzag_decode(n):
    return (n >> 1) ^ -(n & 1)


def _to_signed(val, bits):
    mask = (1 << bits) - 1
    val &= mask
    sign = 1 << (bits - 1)
    return val - (1 << bits) if (val & sign) else val


def _schema_index(root):
    info = cv_protocol.inspect(root)
    if not info.get("available"):
        raise PacketError("Protocol/Schema/*.proto 정의를 찾을 수 없습니다.")
    messages = {m["name"]: m for m in info.get("messages", [])}
    enums = {e["name"]: e for e in info.get("enums", [])}
    cs_by_num = {p["number"]: p for p in info["packets"]["cs"]}
    cs_by_name = {p["name"]: p for p in info["packets"]["cs"]}
    sc_by_num = {p["number"]: p for p in info["packets"]["sc"]}
    return {"messages": messages, "enums": enums, "cs_by_num": cs_by_num,
            "cs_by_name": cs_by_name, "sc_by_num": sc_by_num}


def _encode_single_field(field_def, value, idx):
    fnum = field_def["number"]
    ftype = field_def["type"].split(".")[-1]
    if ftype == "string":
        raw = str(value).encode("utf-8")
        return _encode_varint((fnum << 3) | 2) + _encode_varint(len(raw)) + raw
    if ftype == "bytes":
        if isinstance(value, str):
            s = value.strip()
            try:
                raw = bytes.fromhex(s.replace(" ", "")) if all(c in "0123456789abcdefABCDEF " for c in s) and len(s.replace(" ", "")) % 2 == 0 else base64.b64decode(s)
            except (ValueError, binascii.Error) as exc:
                raise PacketError(f"필드 {field_def['name']} bytes 해석 실패: {exc}") from exc
        else:
            raise PacketError(f"필드 {field_def['name']}는 16진수 문자열이어야 합니다.")
        return _encode_varint((fnum << 3) | 2) + _encode_varint(len(raw)) + raw
    if ftype == "bool":
        bval = 1 if (value is True or str(value).lower() in ("true", "1")) else 0
        return _encode_varint((fnum << 3) | 0) + _encode_varint(bval)
    if ftype in ("sint32", "sint64"):
        ival = int(value)
        return _encode_varint((fnum << 3) | 0) + _encode_varint(_zigzag_encode(ival))
    if ftype in _VARINT_TYPES:
        ival = int(value)
        return _encode_varint((fnum << 3) | 0) + _encode_varint(ival)
    if ftype in idx["enums"]:
        enum_def = idx["enums"][ftype]
        if isinstance(value, str) and not value.lstrip("-").isdigit():
            found = next((v["number"] for v in enum_def["items"] if v["name"] == value), None)
            if found is None:
                raise PacketError(f"열거형 {ftype}에 '{value}' 값이 없습니다.")
            ival = found
        else:
            ival = int(value)
        return _encode_varint((fnum << 3) | 0) + _encode_varint(ival)
    if ftype in _FIXED32_TYPES:
        fmt = "<f" if ftype == "float" else ("<i" if ftype == "sfixed32" else "<I")
        num = float(value) if ftype == "float" else int(value)
        return _encode_varint((fnum << 3) | 5) + struct.pack(fmt, num)
    if ftype in _FIXED64_TYPES:
        fmt = "<d" if ftype == "double" else ("<q" if ftype == "sfixed64" else "<Q")
        num = float(value) if ftype == "double" else int(value)
        return _encode_varint((fnum << 3) | 1) + struct.pack(fmt, num)
    if ftype in idx["messages"]:
        if not isinstance(value, dict):
            raise PacketError(f"중첩 메시지 필드 {field_def['name']}는 객체여야 합니다.")
        nested = encode_message(idx["messages"][ftype], value, idx)
        return _encode_varint((fnum << 3) | 2) + _encode_varint(len(nested)) + nested
    raise PacketError(f"지원하지 않는 필드 타입입니다: {field_def['type']}")


def encode_message(msg_def, fields, idx):
    if not isinstance(fields, dict):
        raise PacketError("패킷 필드는 JSON 객체여야 합니다.")
    out = bytearray()
    for field_def in msg_def["items"]:
        name = field_def["name"]
        if name not in fields or fields[name] is None:
            continue
        val = fields[name]
        if field_def.get("label") == "repeated":
            if not isinstance(val, list):
                raise PacketError(f"repeated 필드 {name}는 배열이어야 합니다.")
            for elem in val:
                out.extend(_encode_single_field(field_def, elem, idx))
        else:
            # proto3 기본값 생략 규칙은 명시적 0/빈 문자열이어도 테스트를 위해 직렬화하거나 기본 생략할 수 있다.
            # 서버와 동일하게 기본값(0, "", False)은 빈 바이트가 되도록 처리해 표준 proto3와 일치시킨다.
            ftype = field_def["type"].split(".")[-1]
            if ftype == "string" and val == "":
                continue
            if ftype == "bool" and (val is False or str(val).lower() in ("false", "0", "")):
                continue
            if ftype in (_VARINT_TYPES | _FIXED32_TYPES | _FIXED64_TYPES) and (val == 0 or val == "0" or val == ""):
                continue
            out.extend(_encode_single_field(field_def, val, idx))
    return bytes(out)


def decode_message(msg_def, data, idx):
    result = {}
    by_num = {f["number"]: f for f in msg_def["items"]}
    # proto3 기본값 채워 넣기 (읽기 편하도록)
    for f in msg_def["items"]:
        ftype = f["type"].split(".")[-1]
        if f.get("label") == "repeated":
            result[f["name"]] = []
        elif ftype == "string":
            result[f["name"]] = ""
        elif ftype == "bool":
            result[f["name"]] = False
        elif ftype in idx["enums"]:
            zero = next((v["name"] for v in idx["enums"][ftype]["items"] if v["number"] == 0), "0")
            result[f["name"]] = f"{zero} (0)"
        elif ftype in (_VARINT_TYPES | _FIXED32_TYPES | _FIXED64_TYPES):
            result[f["name"]] = 0

    pos = 0
    end = len(data)
    while pos < end:
        tag, pos = _decode_varint(data, pos)
        fnum = tag >> 3
        wire = tag & 0x07
        fdef = by_num.get(fnum)

        if wire == 0:
            raw_val, pos = _decode_varint(data, pos)
            if fdef is None:
                result[f"_unknown_{fnum}"] = raw_val
                continue
            ftype = fdef["type"].split(".")[-1]
            if ftype == "bool":
                val = bool(raw_val)
            elif ftype == "sint32":
                val = _zigzag_decode(raw_val)
            elif ftype == "sint64":
                val = _zigzag_decode(raw_val)
            elif ftype == "int32":
                val = _to_signed(raw_val, 32)
            elif ftype == "int64":
                val = _to_signed(raw_val, 64)
            elif ftype in idx["enums"]:
                signed = _to_signed(raw_val, 32)
                ename = next((v["name"] for v in idx["enums"][ftype]["items"] if v["number"] == signed), None)
                val = f"{ename} ({signed})" if ename else signed
            else:
                val = raw_val
        elif wire == 1:
            if pos + 8 > end:
                raise PacketError("fixed64 길이가 부족합니다.")
            chunk = data[pos:pos + 8]
            pos += 8
            if fdef is None:
                result[f"_unknown_{fnum}"] = chunk.hex()
                continue
            ftype = fdef["type"].split(".")[-1]
            fmt = "<d" if ftype == "double" else ("<q" if ftype == "sfixed64" else "<Q")
            val = struct.unpack(fmt, chunk)[0]
        elif wire == 2:
            length, pos = _decode_varint(data, pos)
            if pos + length > end:
                raise PacketError("length-delimited 길이가 부족합니다.")
            chunk = data[pos:pos + length]
            pos += length
            if fdef is None:
                result[f"_unknown_{fnum}"] = chunk.hex()
                continue
            ftype = fdef["type"].split(".")[-1]
            if ftype == "string":
                val = chunk.decode("utf-8", "replace")
            elif ftype == "bytes":
                val = chunk.hex()
            elif ftype in idx["messages"]:
                val = decode_message(idx["messages"][ftype], chunk, idx)
            else:
                # packed repeated varint fallback
                val = chunk.hex()
        elif wire == 5:
            if pos + 4 > end:
                raise PacketError("fixed32 길이가 부족합니다.")
            chunk = data[pos:pos + 4]
            pos += 4
            if fdef is None:
                result[f"_unknown_{fnum}"] = chunk.hex()
                continue
            ftype = fdef["type"].split(".")[-1]
            fmt = "<f" if ftype == "float" else ("<i" if ftype == "sfixed32" else "<I")
            val = struct.unpack(fmt, chunk)[0]
        else:
            raise PacketError(f"지원하지 않는 wire type({wire})입니다.")

        if fdef.get("label") == "repeated":
            result.setdefault(fdef["name"], []).append(val)
        else:
            result[fdef["name"]] = val
    return result


def _hex_spaced(data):
    return " ".join(f"{b:02X}" for b in data)


# ---------------------------------------------------------------- 프로젝트별 TCP 송수신 세션 관리

class _Session:
    def __init__(self, project_id):
        self.project_id = project_id
        self.lock = threading.Lock()
        self.sock = None
        self.thread = None
        self.stop_event = threading.Event()
        self.root = ""
        self.host = "127.0.0.1"
        self.port = 7777
        self.connected = False
        self.sent_count = 0
        self.recv_count = 0
        self.seq = 0
        self.entries = deque(maxlen=MAX_LOG_ENTRIES)

    def _append(self, entry):
        self.seq += 1
        entry["seq"] = self.seq
        entry["time"] = int(time.time() * 1000)
        self.entries.append(entry)
        return entry

    def connect(self, root, host, port):
        self.disconnect(silent=True)
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        sock.settimeout(3.0)
        try:
            sock.connect((host, port))
            sock.settimeout(0.25)
        except OSError as exc:
            sock.close()
            raise PacketError(f"{host}:{port} 접속 실패: {exc}") from exc

        stop_ev = threading.Event()
        with self.lock:
            self.root = root
            self.host = host
            self.port = port
            self.sock = sock
            self.stop_event = stop_ev
            self.connected = True
            self._append({
                "dir": "SYS", "packetType": 0, "packetName": "CONNECT",
                "messageName": "", "bodySize": 0,
                "summary": f"{host}:{port} 서버에 연결했습니다.",
                "decoded": {"host": host, "port": port}, "frameHex": "", "bodyHex": "",
            })
            t = threading.Thread(target=self._recv_loop, args=(sock, stop_ev, root), daemon=True)
            self.thread = t
        t.start()
        return self.snapshot()

    def disconnect(self, silent=False):
        with self.lock:
            sock = self.sock
            stop_ev = self.stop_event
            was_connected = self.connected
            self.sock = None
            self.connected = False
            stop_ev.set()
            if sock is not None:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                try:
                    sock.close()
                except OSError:
                    pass
            if not silent and was_connected:
                self._append({
                    "dir": "SYS", "packetType": 0, "packetName": "DISCONNECT",
                    "messageName": "", "bodySize": 0,
                    "summary": "클라이언트가 연결을 종료했습니다.",
                    "decoded": {}, "frameHex": "", "bodyHex": "",
                })
        return self.snapshot()

    def _recv_loop(self, sock, stop_ev, root):
        buf = bytearray()
        close_reason = "서버가 연결을 닫았습니다."
        try:
            while not stop_ev.is_set():
                try:
                    chunk = sock.recv(4096)
                except socket.timeout:
                    continue
                except OSError as exc:
                    if stop_ev.is_set():
                        return
                    close_reason = f"수신 오류: {exc}"
                    break
                if not chunk:
                    break
                buf.extend(chunk)
                while len(buf) >= HEADER.size:
                    ptype, psize = HEADER.unpack_from(buf, 0)
                    if psize > MAX_BODY_BYTES:
                        close_reason = f"수신 프레임 크기({psize}B)가 한도({MAX_BODY_BYTES}B)를 초과해 연결을 종료했습니다."
                        buf.clear()
                        raise OSError(close_reason)
                    frame_len = HEADER.size + psize
                    if len(buf) < frame_len:
                        break
                    frame = bytes(buf[:frame_len])
                    body = frame[HEADER.size:]
                    del buf[:frame_len]
                    self._record_incoming(root, ptype, body, frame)
        except OSError:
            pass
        finally:
            try:
                sock.close()
            except OSError:
                pass
            if not stop_ev.is_set():
                with self.lock:
                    if self.sock is sock:
                        self.sock = None
                        self.connected = False
                        self._append({
                            "dir": "SYS", "packetType": 0, "packetName": "CLOSED",
                            "messageName": "", "bodySize": 0,
                            "summary": close_reason, "decoded": {}, "frameHex": "", "bodyHex": "",
                        })

    def _record_incoming(self, root, ptype, body, frame):
        pname = f"SC_#{ptype}"
        mname = ""
        decoded = {}
        decode_err = ""
        try:
            idx = _schema_index(root)
            pinfo = idx["sc_by_num"].get(ptype)
            if pinfo:
                pname = pinfo["name"]
                mname = pinfo["message"]
                if mname and mname in idx["messages"]:
                    decoded = decode_message(idx["messages"][mname], body, idx)
        except Exception as exc:
            decode_err = str(exc)

        summary = f"디코딩 오류: {decode_err}" if decode_err else ", ".join(
            f"{k}={v}" for k, v in decoded.items()
        ) or f"({len(body)}B)"
        with self.lock:
            self.recv_count += 1
            self._append({
                "dir": "SC",
                "packetType": ptype,
                "packetName": pname,
                "messageName": mname,
                "bodySize": len(body),
                "summary": summary,
                "decoded": decoded if not decode_err else {"error": decode_err},
                "frameHex": _hex_spaced(frame),
                "bodyHex": _hex_spaced(body),
            })

    def send(self, root, payload):
        mode = str(payload.get("mode") or "schema")
        delivery = str(payload.get("delivery") or "normal")
        if delivery not in ("normal", "split1", "duplicate2"):
            raise PacketError("전송 방식은 normal, split1, duplicate2 중 하나여야 합니다.")

        if mode == "raw":
            try:
                ptype = int(payload.get("rawType", 0))
            except (TypeError, ValueError) as exc:
                raise PacketError("패킷 번호는 정수여야 합니다.") from exc
            if not 0 <= ptype <= 0xFFFF:
                raise PacketError("패킷 번호는 0~65535 범위여야 합니다.")
            hex_text = str(payload.get("bodyHex") or "").replace(" ", "").replace("\n", "").replace("\r", "")
            try:
                body = bytes.fromhex(hex_text) if hex_text else b""
            except ValueError as exc:
                raise PacketError(f"16진수 본문 형식이 올바르지 않습니다: {exc}") from exc
            size_override = payload.get("rawSize")
            if size_override is not None and str(size_override).strip() != "":
                try:
                    header_size = int(size_override)
                except (TypeError, ValueError) as exc:
                    raise PacketError("헤더 크기 재정의 값은 정수여야 합니다.") from exc
                if not 0 <= header_size <= 0xFFFF:
                    raise PacketError("헤더 크기는 0~65535 범위여야 합니다.")
            else:
                header_size = len(body)
            frame = HEADER.pack(ptype, header_size) + body
            pname = str(payload.get("label") or f"RAW_#{ptype}")
            mname = "RAW"
            decoded = {"rawType": ptype, "headerSize": header_size, "actualBodyBytes": len(body)}
            summary = f"RAW type={ptype}, hdrSize={header_size}B, body={len(body)}B"
        else:
            idx = _schema_index(root)
            raw_pt = payload.get("packetType")
            pinfo = None
            if isinstance(raw_pt, int) or (isinstance(raw_pt, str) and raw_pt.isdigit()):
                pinfo = idx["cs_by_num"].get(int(raw_pt))
            elif isinstance(raw_pt, str):
                pinfo = idx["cs_by_name"].get(raw_pt)
            if pinfo is None or pinfo["number"] == 0:
                raise PacketError(f"유효한 ECSPacket이 아닙니다: {raw_pt}")
            ptype = pinfo["number"]
            pname = pinfo["name"]
            mname = pinfo["message"]
            fields = payload.get("fields") or {}
            body = encode_message(idx["messages"][mname], fields, idx) if mname in idx["messages"] else b""
            if len(body) > MAX_BODY_BYTES:
                raise PacketError(f"직렬화 본문 크기({len(body)}B)가 최대 허용치({MAX_BODY_BYTES}B)를 초과했습니다.")
            frame = HEADER.pack(ptype, len(body)) + body
            decoded = decode_message(idx["messages"][mname], body, idx) if mname in idx["messages"] else fields
            summary = ", ".join(f"{k}={v}" for k, v in decoded.items()) or f"({len(body)}B)"

        wire = frame + frame if delivery == "duplicate2" else frame
        with self.lock:
            sock = self.sock
            if sock is None or not self.connected:
                raise PacketError("먼저 서버에 접속해 주세요.")
            try:
                if delivery == "split1":
                    for i in range(len(wire)):
                        sock.sendall(wire[i:i + 1])
                        time.sleep(0.001)
                else:
                    sock.sendall(wire)
            except OSError as exc:
                self.connected = False
                raise PacketError(f"전송 실패: {exc}") from exc

            self.sent_count += 2 if delivery == "duplicate2" else 1
            tag = " [1B 분할]" if delivery == "split1" else (" [2회 병합]" if delivery == "duplicate2" else "")
            entry = self._append({
                "dir": "CS",
                "packetType": ptype,
                "packetName": pname,
                "messageName": mname,
                "bodySize": len(body),
                "summary": summary + tag,
                "decoded": decoded,
                "frameHex": _hex_spaced(frame),
                "bodyHex": _hex_spaced(body),
            })
        return {"entry": entry, "status": self.snapshot()}

    def clear(self):
        with self.lock:
            self.entries.clear()
        return self.snapshot()

    def snapshot(self, since=0):
        with self.lock:
            items = [e for e in self.entries if e["seq"] > since]
            return {
                "connected": self.connected,
                "host": self.host,
                "port": self.port,
                "sentCount": self.sent_count,
                "recvCount": self.recv_count,
                "lastSeq": self.seq,
                "entries": items,
            }


class PacketManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._sessions = {}

    def _session(self, project_id):
        with self._lock:
            s = self._sessions.get(project_id)
            if s is None:
                s = _Session(project_id)
                self._sessions[project_id] = s
            return s

    def connect(self, project_id, root, body):
        host = str(body.get("host") or "127.0.0.1").strip().lower()
        if host not in ALLOWED_HOSTS:
            raise PacketError("보안을 위해 로컬 서버(127.0.0.1 또는 localhost)에만 접속할 수 있습니다.")
        try:
            port = int(body.get("port", 7777))
        except (TypeError, ValueError) as exc:
            raise PacketError("포트 번호는 1~65535 정수여야 합니다.") from exc
        if not 1 <= port <= 65535:
            raise PacketError("포트 번호는 1~65535 범위여야 합니다.")
        return self._session(project_id).connect(root, host, port)

    def disconnect(self, project_id):
        return self._session(project_id).disconnect()

    def send(self, project_id, root, body):
        return self._session(project_id).send(root, body)

    def clear(self, project_id):
        return self._session(project_id).clear()

    def status(self, project_id, since=0):
        return self._session(project_id).snapshot(since)
