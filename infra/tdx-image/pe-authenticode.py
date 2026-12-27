#!/usr/bin/env python3
"""Zero-dependency PE32+ Authenticode SHA-256 and SHA-384 digest calculator.

Computes the exact Microsoft PE/COFF Authenticode digest matching EDK2/TDVF
EV_EFI_BOOT_SERVICES_APPLICATION measurements in Intel TDX CCEL RTMR[1].
The digest excludes the PE CheckSum field, the Certificate Table directory entry
(DataDirectory[4]), and the trailing Authenticode certificate table itself, so
it is invariant under sbsign and sbattach --remove.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import struct
import sys
from pathlib import Path


def compute_authenticode(path: Path) -> dict[str, object]:
    data = path.read_bytes()
    if len(data) < 0x40 or data[:2] != b"MZ":
        raise ValueError(f"{path}: missing MZ DOS header")

    pe_off = struct.unpack_from("<I", data, 0x3C)[0]
    if pe_off + 24 > len(data) or data[pe_off : pe_off + 4] != b"PE\x00\x00":
        raise ValueError(f"{path}: missing PE signature")

    coff_off = pe_off + 4
    num_sections = struct.unpack_from("<H", data, coff_off + 2)[0]
    opt_size = struct.unpack_from("<H", data, coff_off + 16)[0]
    opt_off = coff_off + 20
    if opt_off + opt_size > len(data):
        raise ValueError(f"{path}: truncated PE optional header")

    magic = struct.unpack_from("<H", data, opt_off)[0]
    if magic != 0x20B:
        raise ValueError(f"{path}: expected PE32+ (0x20b), got {hex(magic)}")

    size_of_headers = struct.unpack_from("<I", data, opt_off + 60)[0]
    checksum_off = opt_off + 64
    num_rva_and_sizes = struct.unpack_from("<I", data, opt_off + 108)[0]
    if num_rva_and_sizes <= 4:
        raise ValueError(f"{path}: missing Certificate Table data directory entry")

    sec_dir_off = opt_off + 112 + 4 * 8
    cert_rva, cert_size = struct.unpack_from("<II", data, sec_dir_off)
    if cert_rva != 0:
        if cert_rva + cert_size != len(data):
            raise ValueError(
                f"{path}: certificate table (rva={cert_rva}, size={cert_size}) "
                f"does not end at file length ({len(data)})"
            )
        file_end = cert_rva
    else:
        if cert_size != 0:
            raise ValueError(f"{path}: cert_rva=0 with non-zero cert_size={cert_size}")
        file_end = len(data)

    sec_table_off = opt_off + opt_size
    if sec_table_off + num_sections * 40 > len(data):
        raise ValueError(f"{path}: truncated section table")

    sections: list[tuple[int, int]] = []
    for i in range(num_sections):
        off = sec_table_off + i * 40
        raw_size, raw_ptr = struct.unpack_from("<II", data, off + 16)
        if raw_size > 0:
            if raw_ptr + raw_size > file_end:
                raise ValueError(
                    f"{path}: section {i} ({raw_ptr}+{raw_size}) exceeds signed image end ({file_end})"
                )
            sections.append((raw_ptr, raw_size))
    sections.sort(key=lambda item: item[0])

    if size_of_headers > file_end or sec_dir_off + 8 > size_of_headers:
        raise ValueError(f"{path}: invalid SizeOfHeaders={size_of_headers}")

    digests: dict[str, str] = {}
    for alg in ("sha256", "sha384"):
        h = hashlib.new(alg)
        h.update(data[:checksum_off])
        h.update(data[checksum_off + 4 : sec_dir_off])
        h.update(data[sec_dir_off + 8 : size_of_headers])

        sum_hashed = size_of_headers
        for ptr, size in sections:
            if ptr < sum_hashed:
                raise ValueError(f"{path}: overlapping PE sections at {ptr} < {sum_hashed}")
            h.update(data[ptr : ptr + size])
            sum_hashed = ptr + size

        if file_end > sum_hashed:
            h.update(data[sum_hashed:file_end])

        digests[alg] = h.hexdigest()

    return {
        "file": str(path),
        "fileSizeBytes": len(data),
        "signed": cert_rva != 0 and cert_size > 0,
        "certificateTableSizeBytes": cert_size,
        "authenticodeSha256": digests["sha256"],
        "authenticodeSha384": digests["sha384"],
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Compute PE32+ Authenticode SHA-256 and SHA-384 digests.")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--json", metavar="PE_FILE", help="Print Authenticode digests as JSON for PE_FILE.")
    group.add_argument(
        "--assert-match",
        nargs=2,
        metavar=("UNSIGNED_PE", "SIGNED_PE"),
        help="Assert UNSIGNED_PE and SIGNED_PE have identical Authenticode SHA-256 and SHA-384 digests.",
    )
    args = parser.parse_args(argv)

    if args.json:
        result = compute_authenticode(Path(args.json))
        print(json.dumps(result, sort_keys=True))
        return 0

    unsigned_path, signed_path = Path(args.assert_match[0]), Path(args.assert_match[1])
    u = compute_authenticode(unsigned_path)
    s = compute_authenticode(signed_path)
    if (
        u["authenticodeSha256"] != s["authenticodeSha256"]
        or u["authenticodeSha384"] != s["authenticodeSha384"]
    ):
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": "AUTHENTICODE_DIGEST_MISMATCH",
                    "unsigned": u,
                    "signed": s,
                },
                sort_keys=True,
            ),
            file=sys.stderr,
        )
        return 1
    print(
        json.dumps(
            {
                "ok": True,
                "authenticodeSha256": u["authenticodeSha256"],
                "authenticodeSha384": u["authenticodeSha384"],
            },
            sort_keys=True,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
