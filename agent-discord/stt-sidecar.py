#!/usr/bin/env python3
"""STT sidecar for agent-discord: faster-whisper over NDJSON.

The voice helper writes finished phrase WAVs (16 kHz mono) to temp files and
asks this sidecar to transcribe them. The model loads once, in the background,
on the first request; later phrases reuse the loaded model.

stdin  : {"cmd":"transcribe","id":"t1","wavPath":"C:/.../stt-t1.wav","language":"ru"}
         {"cmd":"shutdown"}
stdout : {"type":"model-loading","model":"base"}
         {"type":"ready","model":"base"}
         {"id":"t1","text":"привет","language":"ru","durationMs":412,"audioMs":1800}
         {"id":"t1","error":"..."}

Env    : STT_MODEL (base), STT_DEVICE (cpu), STT_COMPUTE (int8),
         STT_LANGUAGE (ru)
"""
import json
import os
import sys
import time

# Force UTF-8 I/O: Windows consoles default to cp1251/cp866 and Russian text
# would crash the encoder.
try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass


def _patch_av_open():
    """faster-whisper passes ``metadata_errors`` to ``av.open``, but some av
    builds reject that keyword. Wrap ``av.open`` so the call is retried without
    the kwarg when the installed av does not support it."""
    try:
        import av
    except Exception:
        return
    if getattr(av.open, "_stt_compat", False):
        return
    _orig_open = av.open

    def _compat_open(file, mode="r", metadata_errors=None, **kwargs):
        try:
            return _orig_open(file, mode=mode, metadata_errors=metadata_errors, **kwargs)
        except TypeError:
            return _orig_open(file, mode=mode, **kwargs)

    _compat_open._stt_compat = True
    av.open = _compat_open


_patch_av_open()

_model = None


def _log(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def get_model():
    global _model
    if _model is None:
        from faster_whisper import WhisperModel

        name = os.environ.get("STT_MODEL", "base")
        device = os.environ.get("STT_DEVICE", "cpu")
        compute = os.environ.get("STT_COMPUTE", "int8")
        _log({"type": "model-loading", "model": name})
        # First use downloads the model from HuggingFace (~74 MB for base).
        _model = WhisperModel(name, device=device, compute_type=compute)
        _log({"type": "ready", "model": name})
    return _model


def transcribe(cmd):
    rid = str(cmd.get("id", ""))
    try:
        model = get_model()
        wav_path = cmd.get("wavPath")
        if not wav_path:
            raise ValueError("no wavPath")
        language = cmd.get("language") or os.environ.get("STT_LANGUAGE", "ru")
        t0 = time.time()
        segments, info = model.transcribe(
            wav_path,
            language=language,
            vad_filter=True,
        )
        text = " ".join(s.text.strip() for s in segments).strip()
        _log({
            "id": rid,
            "text": text,
            "language": getattr(info, "language", language) or language,
            "durationMs": int((time.time() - t0) * 1000),
            "audioMs": int(float(getattr(info, "duration", 0.0)) * 1000),
        })
    except Exception as e:  # noqa: BLE001 — report, never crash the sidecar
        _log({"id": rid, "error": "%s: %s" % (type(e).__name__, e)})


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception as e:
            _log({"error": "bad json: %s" % e})
            continue
        c = cmd.get("cmd")
        if c == "transcribe":
            transcribe(cmd)
        elif c == "shutdown":
            break
        else:
            _log({"error": "unknown cmd: %s" % c})


if __name__ == "__main__":
    main()