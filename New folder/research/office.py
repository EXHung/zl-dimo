"""Read a private byte copy. Do not launch Office, macros or external links."""
import datetime
import io
import json
import sys
import zipfile
from xml.etree import ElementTree as ET


def xml(archive, name):
    raw = archive.read(name)
    if b"<!DOCTYPE" in raw.upper():
        raise ValueError("OFFICE_DTD")
    return ET.fromstring(raw)


def word(archive):
    lines, units = [], []
    files = [name for name in archive.namelist()
             if name == "word/document.xml" or name.startswith(
                 ("word/header", "word/footer", "word/footnotes", "word/endnotes")) and name.endswith(".xml")]
    for file in files:
        root = xml(archive, file)
        is_body = file == "word/document.xml"
        part = "" if is_body else file[5:-4] + "."
        parent = root.find("{*}body") if is_body else root
        table_count = 0
        paragraph_count = 0
        for index, element in enumerate(parent, 1):
            if element.tag.endswith("}tbl"):
                table_count += 1
                for ri, row in enumerate(element.findall("{*}tr"), 1):
                    loc = f"{part}T{table_count}R{ri}"
                    cells, grid = [], 1
                    for cell in row.findall("{*}tc"):
                        span = cell.find("{*}tcPr/{*}gridSpan")
                        width = int(next(iter(span.attrib.values()), "1")) if span is not None else 1
                        raw = " ".join("".join(t.text or "" for t in p.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t"))
                                       for p in cell.findall(".//{*}p")).strip()
                        merge = cell.find("{*}tcPr/{*}vMerge")
                        cells.append(dict(loc=f"{loc}C{grid}", value=raw, span=width,
                                          vertical=next(iter(merge.attrib.values()), "continue") if merge is not None else None))
                        grid += width
                    lines.append(dict(loc=loc, part=part or "document", cells=cells,
                                      text=" | ".join(c["value"] for c in cells)))
            else:
                paragraphs = [element] if element.tag.endswith("}p") else element.findall(".//{*}p")
                text = " ".join("".join(t.text or "" for t in p.findall(".//{*}t")) for p in paragraphs).strip()
                if text:
                    paragraph_count += 1
                    lines.append(dict(loc=f"{part}P{index}", part=part or "document", text=text))
        units.append(dict(key=part.rstrip(".") or "document", tables=table_count, paragraphs=paragraph_count))
    return dict(kind="DOCX", units=units, lines=lines,
                embedded=sum(n.startswith("word/media/") and not n.endswith("/") for n in archive.namelist()))


def excel(blob, archive):
    from openpyxl import load_workbook
    raw = load_workbook(io.BytesIO(blob), read_only=False, data_only=False, keep_links=False)
    cached = load_workbook(io.BytesIO(blob), read_only=False, data_only=True, keep_links=False)
    units, lines = [], []
    try:
        for sheet in raw.worksheets:
            values = cached[sheet.title]
            used = [c for c in sheet._cells.values() if c.value is not None]
            formulas = [c for c in used if c.data_type == "f"]
            unit = dict(key=sheet.title, hidden=sheet.sheet_state, populated=len(used),
                        merged=sorted(map(str, sheet.merged_cells.ranges)), formulas=len(formulas),
                        formulaNoCache=sum(values[c.coordinate].value is None for c in formulas))
            units.append(unit)
            for cell in sorted(used, key=lambda c: (c.row, c.column)):
                val = values[cell.coordinate].value if cell.data_type == "f" else cell.value
                if isinstance(val, (datetime.date, datetime.datetime, datetime.time)):
                    val = val.isoformat()
                loc = f"{sheet.title}!{cell.coordinate}"
                lines.append(dict(loc=loc, part=sheet.title, text="" if val is None else str(val),
                                  cells=[dict(loc=loc, value=val, numeric=cell.data_type in ("n", "f") and isinstance(val, (int, float)),
                                              formula=cell.data_type == "f", row=cell.row, column=cell.column)]))
    finally:
        raw.close()
        cached.close()
    return dict(kind="XLSX", units=units, lines=lines,
                embedded=sum(n.startswith("xl/media/") and not n.endswith("/") for n in archive.namelist()))


blob = sys.stdin.buffer.read()
with zipfile.ZipFile(io.BytesIO(blob)) as package:
    files = package.infolist()
    if len(files) > 1500 or sum(f.file_size for f in files) > 180_000_000:
        raise ValueError("OFFICE_PACKAGE_LIMIT")
    if "word/document.xml" in package.namelist():
        result = word(package)
    elif "xl/workbook.xml" in package.namelist():
        result = excel(blob, package)
    else:
        raise ValueError("OFFICE_FORMAT_UNKNOWN")
print(json.dumps(result, ensure_ascii=True, default=str))
