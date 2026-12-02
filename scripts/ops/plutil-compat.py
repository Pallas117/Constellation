#!/usr/bin/env python3
"""Apple-compatible `plutil` subset for running the ops tests on Linux (GAU-270).

Kali/Debian's /usr/bin/plutil is GNUstep's, with a different command line, so on a Linux gatebox the
ops tests put this file on PATH as `plutil` (only when the host is not macOS). It implements exactly
the forms gauss-services.sh and its tests use:
  plutil -create xml1 FILE
  plutil -insert KEYPATH -string VALUE FILE
  plutil -extract KEYPATH raw|json -o - FILE     (raw: scalars only; json: compact, like Apple's)
  plutil -lint -s FILE...
KEYPATH is dot-separated; a number indexes an array (ProgramArguments.1). Exit 1 on any error.
"""
import json
import plistlib
import sys


def die(msg):
    sys.stderr.write(msg + "\n")
    sys.exit(1)


def load(path):
    with open(path, "rb") as f:
        return plistlib.load(f)


def walk(obj, keypath):
    for part in keypath.split("."):
        if isinstance(obj, list):
            if not part.isdigit() or int(part) >= len(obj):
                raise KeyError(part)
            obj = obj[int(part)]
        elif isinstance(obj, dict):
            obj = obj[part]
        else:
            raise KeyError(part)
    return obj


def main(a):
    if len(a) == 3 and a[0] == "-create" and a[1] == "xml1":
        with open(a[2], "wb") as f:
            plistlib.dump({}, f, fmt=plistlib.FMT_XML)
        return
    if len(a) == 5 and a[0] == "-insert" and a[2] == "-string":
        key, value, path = a[1], a[3], a[4]
        data = load(path)
        *parents, last = key.split(".")
        node = walk(data, ".".join(parents)) if parents else data
        if not isinstance(node, dict) or last in node:
            die(f"Could not modify plist, error: key {key} exists or parent is not a dictionary")
        node[last] = value
        with open(path, "wb") as f:
            plistlib.dump(data, f, fmt=plistlib.FMT_XML)
        return
    if len(a) == 6 and a[0] == "-extract" and a[2] in ("raw", "json") and a[3:5] == ["-o", "-"]:
        try:
            value = walk(load(a[5]), a[1])
        except (KeyError, OSError, plistlib.InvalidFileException, ValueError):
            die(f"{a[5]}: Could not extract value, error: No value at that key path or invalid key path: {a[1]}")
        if a[2] == "json":
            sys.stdout.write(json.dumps(value, separators=(",", ":")))
        elif isinstance(value, bool):
            sys.stdout.write("true\n" if value else "false\n")
        elif isinstance(value, (str, int, float)):
            sys.stdout.write(f"{value}\n")
        else:
            die(f"{a[5]}: Could not extract value, error: Value at [{a[1]}] is a container; use json")
        return
    if len(a) >= 3 and a[0] == "-lint" and a[1] == "-s":
        bad = 0
        for path in a[2:]:
            try:
                load(path)
            except Exception as e:  # report every file, like Apple's lint
                sys.stdout.write(f"{path}: {e}\n")
                bad = 1
        sys.exit(bad)
    die("plutil-compat: unsupported form: plutil " + " ".join(a))


if __name__ == "__main__":
    main(sys.argv[1:])
