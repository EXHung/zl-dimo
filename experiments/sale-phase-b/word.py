"""Read uploaded Word bytes only. No extraction of zip paths or external relationships."""
import io
import json
import sys
import zipfile
from xml.etree import ElementTree as ET

result=[]
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    for entry in z.infolist():
        name=entry.filename
        if name!='word/document.xml' and not name.startswith(('word/header','word/footer','word/footnotes','word/endnotes','word/comments')):
            continue
        if entry.file_size>25000000:
            raise ValueError('office_limit')
        raw=z.read(entry)
        if b'<!DOCTYPE' in raw.upper():
            raise ValueError('unsupported_document')
        root=ET.fromstring(raw)
        body=root.find('{*}body') if name=='word/document.xml' else root
        table=0
        prefix='' if name=='word/document.xml' else name[5:-4]+'.'
        def value(node):
            return ' '.join(''.join(s.text or '' for s in p.iterfind('.//{*}t')) for p in node.iter() if p.tag.endswith('}p')).strip()
        for idx,item in enumerate(body,1):
            if item.tag.endswith('}tbl'):
                table+=1
                for row,tr in enumerate(item.findall('{*}tr'),1):
                    cells=[value(tc) for tc in tr.findall('{*}tc')]
                    result.append(dict(loc=prefix+f'T{table}R{row}',text=' | '.join(cells),cells=cells))
            elif value(item):
                result.append(dict(loc=prefix+f'P{idx}',text=value(item)))
print(json.dumps(result))
