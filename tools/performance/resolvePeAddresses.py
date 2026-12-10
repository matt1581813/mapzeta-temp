"""Resolve recorded module-relative addresses using local PE exports and x64 unwind ranges,without symbol downloads."""
import bisect
import hashlib
import json
import struct
import sys
from pathlib import Path


def _read_pe(path):
    """Read one actual module and expose only verified PE export/unwind facts."""
    data = path.read_bytes()
    assert data[:2] == b'MZ'
    pe = struct.unpack_from('<I', data, 0x3c)[0]
    assert data[pe:pe + 4] == b'PE\0\0'
    sections, optional_size = struct.unpack_from('<H', data, pe + 6)[0], struct.unpack_from('<H', data, pe + 20)[0]
    optional = pe + 24
    assert struct.unpack_from('<H', data, optional)[0] == 0x20b
    ranges = []
    for index in range(sections):
        at = optional + optional_size + 40 * index
        virtual_size, rva, raw_size, raw_at = struct.unpack_from('<IIII', data, at + 8)
        ranges.append((rva, rva + max(virtual_size, raw_size), raw_at))

    def offset(rva):
        """Translate an admitted PE section RVA to its actual file offset."""
        for start, end, raw in ranges:
            if start <= rva < end:
                return raw + rva - start
        raise ValueError(f'RVA outside PE sections: {rva:x}')

    export_rva, export_size = struct.unpack_from('<II', data, optional + 112)
    exports = {}
    if export_rva:
        at = offset(export_rva)
        count, names, functions_rva, names_rva, ordinals_rva = struct.unpack_from('<IIIII', data, at + 20)
        for index in range(names):
            name_rva = struct.unpack_from('<I', data, offset(names_rva) + index * 4)[0]
            name_at = offset(name_rva)
            name = data[name_at:data.index(b'\0', name_at)].decode('ascii')
            ordinal = struct.unpack_from('<H', data, offset(ordinals_rva) + index * 2)[0]
            function_rva = struct.unpack_from('<I', data, offset(functions_rva) + ordinal * 4)[0]
            if not export_rva <= function_rva < export_rva + export_size:
                exports.setdefault(function_rva, []).append(name)
    pdata_rva, pdata_size = struct.unpack_from('<II', data, optional + 112 + 3 * 8)
    functions = []
    if pdata_rva:
        at = offset(pdata_rva)
        functions = [struct.unpack_from('<III', data, at + i) for i in range(0, pdata_size - 11, 12)]
        functions.sort()
    return data, offset, exports, functions, struct.unpack_from('<I', data, optional + 56)[0]


def main(config_path):
    """Retain exact export matches separately from nearby but unproven names."""
    config = json.loads(Path(config_path).read_text(encoding='utf-8'))
    inventory = json.loads(Path(config['inventory']).read_text(encoding='utf-8'))
    output = []
    for name, addresses in config['addresses'].items():
        module = next(m for m in inventory['images'] if Path(m['path']).name.lower() == name.lower())
        path = Path(module['path'])
        data, offset, exports, functions, image_size = _read_pe(path)
        assert image_size == module['imageEnd'] - module['imageBase'], name
        starts = [f[0] for f in functions]
        export_starts = sorted(exports)
        rows = []
        for address in addresses:
            at = bisect.bisect_right(starts, address) - 1
            function = functions[at] if at >= 0 and address < functions[at][1] else None
            chain = []
            current = function
            while current:
                assert current not in chain, 'Malformed cyclic unwind chain'
                chain.append(current)
                unwind_at = offset(current[2])
                if not data[unwind_at] >> 3 & 4:
                    break
                count = data[unwind_at + 2]
                current = struct.unpack_from('<III', data, unwind_at + 4 + ((count + 1) & ~1) * 2)
            names = []
            for start, _, _ in chain:
                names.extend(exports.get(start, []))
            before = bisect.bisect_right(export_starts, address) - 1
            nearest = export_starts[before] if before >= 0 else None
            stub = nearest is not None and address - nearest < 32 and data[offset(nearest):offset(nearest) + 4] == b'\x4c\x8b\xd1\xb8'
            rows.append({'rva':hex(address),'runtimeRanges':[{'begin':hex(a),'end':hex(b)} for a,b,_ in chain],
                         'exactRuntimeExportNames':names,'syscallStubExportNames':exports[nearest] if stub else [],
                         'nearestExportNotAttribution':None if nearest is None else {'rva':hex(nearest),'offset':address-nearest,'names':exports[nearest]}})
        output.append({'module':str(path),'sha256':hashlib.sha256(data).hexdigest(),'imageSizeMatched':True,'addresses':rows})
    with Path(config['output']).open('x',encoding='utf-8') as target:
        json.dump(output,target,indent=2)
    for module in output:
        for row in module['addresses']:
            print(Path(module['module']).name,row['rva'],row['exactRuntimeExportNames'] or row['syscallStubExportNames'] or ['unresolved'])


if __name__ == '__main__':
    main(sys.argv[1])
