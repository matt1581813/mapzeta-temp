"""Select official UE dependency records and publish only verified missing files."""
import filecmp
import uuid
import json
import os
import pathlib
import sys
import xml.etree.ElementTree as ET


def _io_path(path):
    """Preserve admitted long UE filenames through Win32 extended-path I/O."""
    return pathlib.Path('\\\\?\\'+str(path)) if os.name == 'nt' else path


def _prepare(config, evidence, engine, staging):
    """Create a reduced manifest retaining the official file/blob/pack identities."""
    original = engine / 'Engine/Build/Commit.gitdeps.xml'
    wanted = set(config['selectedFiles'])
    files, blobs, packs = {}, {}, {}
    needed_blobs, needed_packs = set(), set()
    iterator = ET.iterparse(original, events=('start', 'end'))
    _, root = next(iterator)
    attributes = dict(root.attrib)
    for event, node in iterator:
        if event != 'end':
            continue
        if node.tag == 'File' and node.attrib['Name'] in wanted:
            files[node.attrib['Name']] = dict(node.attrib)
            needed_blobs.add(node.attrib['Hash'])
        elif node.tag == 'Blob' and node.attrib['Hash'] in needed_blobs:
            blobs[node.attrib['Hash']] = dict(node.attrib)
            needed_packs.add(node.attrib['PackHash'])
        elif node.tag == 'Pack' and node.attrib['Hash'] in needed_packs:
            packs[node.attrib['Hash']] = dict(node.attrib)
        node.clear()
    if set(files) != wanted:
        raise ValueError('Requested files absent from the official manifest: ' + str(wanted - set(files)))
    compressed = sum(int(row['CompressedSize']) for row in packs.values())
    if compressed > config['maximumCompressedMiB'] * 1024**2:
        raise ValueError('Selection exceeds the admitted download budget')
    manifest = ET.Element('DependencyManifest', attributes)
    for section, tag, rows in [('Files', 'File', files.values()), ('Blobs', 'Blob', blobs.values()), ('Packs', 'Pack', packs.values())]:
        parent = ET.SubElement(manifest, section)
        for row in rows:
            ET.SubElement(parent, tag, row)
    path = staging / 'Engine/Build/Selected.gitdeps.xml'
    path.parent.mkdir(parents=True, exist_ok=True)
    # A new stage never inherits a whole-engine working manifest or its cleanup operations.
    with path.open('xb') as stream:
        ET.ElementTree(manifest).write(stream, encoding='utf-8', xml_declaration=True)
    selected = [{'path':name, 'sha1':row['Hash'], 'bytes':int(blobs[row['Hash']]['Size'])} for name, row in files.items()]
    plan = {'status':'prepared-only', 'staging':str(staging), 'manifestPath':str(original),
            'compressedMiB':compressed/1024**2, 'expandedMiB':sum(row['bytes'] for row in selected)/1024**2,
            'selected':selected}
    (evidence / 'selection.json').write_text(json.dumps(plan, indent=2)+'\n', encoding='utf-8')
    print(json.dumps({'status':plan['status'], 'selectedFiles':len(selected), 'compressedMiB':plan['compressedMiB'], 'expandedMiB':plan['expandedMiB'], 'evidence':str(evidence)}, indent=2))


def _publish(evidence, engine, staging):
    """Copy exact verified bytes through same-volume staging; existing destinations are never replaced."""
    plan = json.loads((evidence / 'selection.json').read_text(encoding='utf-8'))
    published = []
    for row in plan['selected']:
        source = (staging / row['path']).resolve()
        target = (engine / row['path']).resolve()
        if not source.is_relative_to(staging) or not target.is_relative_to(engine):
            raise ValueError('Dependency path escaped an admitted tree')
        source, target = _io_path(source), _io_path(target)
        if source.stat().st_size != row['bytes']:
            raise ValueError('Downloaded dependency length mismatch: '+row['path'])
        if target.exists():
            if not filecmp.cmp(source, target, shallow=False):
                raise ValueError('Existing engine file differs; no overwrite: '+row['path'])
            published.append({**row, 'result':'already-identical'})
            continue
        temporary = _io_path(staging / ('publish-'+str(uuid.uuid4())))
        with source.open('rb') as reader, temporary.open('xb') as writer:
            while chunk := reader.read(1024*1024):
                writer.write(chunk)
        if temporary.stat().st_size != row['bytes']:
            raise ValueError('Saved dependency length mismatch: '+row['path'])
        target.parent.mkdir(parents=True, exist_ok=True)
        os.rename(temporary, target)
        published.append({**row, 'result':'verified-published'})
    result = {'status':'published', 'files':published}
    (evidence / 'publication.json').write_text(json.dumps(result, indent=2)+'\n', encoding='utf-8')
    print(json.dumps({'status':result['status'], 'files':len(published), 'published':sum(row['result']=='verified-published' for row in published), 'evidence':str(evidence)}, indent=2))


def main():
    """Prepare or publish a resource-bounded selection specified by an explicit local config."""
    config = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
    engine = pathlib.Path(config['engineRoot']).resolve()
    staging = pathlib.Path(config['stagingRoot']).resolve()
    evidence = pathlib.Path(config['evidenceRoot']).resolve()
    if not staging.is_relative_to(engine / '.tmp/.build') or staging.drive != engine.drive:
        raise ValueError('Selection staging must remain in this engine build tree on the same volume')
    evidence.mkdir(parents=True, exist_ok=True)
    if sys.argv[2] == 'prepare':
        _prepare(config, evidence, engine, staging)
    elif sys.argv[2] == 'publish':
        _publish(evidence, engine, staging)
    else:
        raise ValueError('Mode must be prepare or publish')


if __name__ == '__main__':
    main()
