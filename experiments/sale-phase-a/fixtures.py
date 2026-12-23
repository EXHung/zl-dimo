"""Generate deterministic, minimal OOXML originals in memory. No access to local mail or files."""
from base64 import b64encode
from io import BytesIO
import json
import sys
from xml.sax.saxutils import escape
from zipfile import ZipFile, ZipInfo

REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
OFFICE = "application/vnd.openxmlformats-officedocument."


def package(root, main, parts, children):
    def rels(entries):
        return ('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                + ''.join(f'<Relationship Id="rId{i}" Type="{REL}/{kind}" Target="{path}"/>'
                          for i, (kind, path) in enumerate(entries, 1)) + '</Relationships>')

    content = ('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
               '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
               '<Default Extension="xml" ContentType="application/xml"/>')
    files = {'_rels/.rels': rels([('officeDocument', root+'/'+main)]),
             root+'/_rels/'+main+'.rels': rels(children)}
    for path, (kind, xml) in parts.items():
        files[root+'/'+path] = xml
        content += f'<Override PartName="/{root}/{path}" ContentType="{OFFICE}{kind}+xml"/>'
    files['[Content_Types].xml'] = content + '</Types>'
    buffer = BytesIO()
    with ZipFile(buffer, 'w') as z:
        for name, xml in files.items():
            z.writestr(ZipInfo(name), xml.encode())
    return b64encode(buffer.getvalue()).decode()


def word():
    ns = f'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="{REL}"'
    def para(text):
        return f'<w:p><w:r><w:t>{escape(text)}</w:t></w:r></w:p>'

    rows = [['Cơ sở', 'Phòng', 'Gói', 'Từ', 'Đến hết', 'TA', 'Trực tiếp']]
    for site, prices in [('DEMO_A', ['1.540.000', '1.780.000', '1.540.000']),
                         ('DEMO_B', ['1.300.000', '1.540.000', '1.300.000'])]:
        for (start, end), price in zip([('01/01/2027', '31/05/2027'), ('01/06/2027', '31/08/2027'),
                                        ('01/09/2027', '31/12/2027')], prices):
            # Same amount in a different column is intentional.
            rows.append([site, 'Deluxe Garden', 'BB', start, end, price, price])
    table = ''.join('<w:tr>'+''.join('<w:tc>'+para(x)+'</w:tc>' for x in row)+'</w:tr>' for row in rows)
    body = (para('DEMO_A và DEMO_B | 01/01/2027 đến hết 31/12/2027 | VND/phòng/đêm | 2 người lớn')
            + para('BB gồm ăn sáng, VAT và phí phục vụ')
            + '<w:tbl><w:tblGrid>' + '<w:gridCol w:w="1200"/>'*7 + '</w:tblGrid>' + table + '</w:tbl>'
            + para('DEMO_A xem phụ lục MEALS. DEMO_B xem phụ lục ANNEX_B, đủ 3 trang.')
            + '<w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>'
            + '<w:sectPr><w:headerReference w:type="default" r:id="rId1"/>'
              '<w:footerReference w:type="default" r:id="rId2"/></w:sectPr>')
    return package('word', 'document.xml', {
        'document.xml': ('wordprocessingml.document.main', f'<w:document {ns}><w:body>{body}</w:body></w:document>'),
        'header1.xml': ('wordprocessingml.header', f'<w:hdr {ns}>'+para('RATES v1 | 2027')+'</w:hdr>'),
        'footer1.xml': ('wordprocessingml.footer', f'<w:ftr {ns}>'+para('Mẫu giả lập, không bán')+'</w:ftr>'),
        'footnotes.xml': ('wordprocessingml.footnotes', f'<w:footnotes {ns}><w:footnote w:id="1">'
                          + para('Trực tiếp không áp dụng cho TA')+'</w:footnote></w:footnotes>'),
    }, [('header', 'header1.xml'), ('footer', 'footer1.xml'), ('footnotes', 'footnotes.xml')])


def excel(ambiguous=False):
    ns = f'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="{REL}"'
    rows = [
        ['DEMO_A | TA | Deluxe Garden | 01/01/2027 đến hết 31/12/2027 | VND | MEALS v1'],
        ['Điều kiện', 'BB', 'HB', 'AI'],
        ['Ngủ chung từ đủ 6 đến dưới 12 tuổi, tối đa 1 trẻ/phòng, gồm ăn sáng, VND/trẻ/đêm',
         '180.000', '310.000', '490.000'],
        ['Cộng vào BB, VND/phòng/đêm', None, '540.000', '1.160.000'],
        ['Dưới 6 tuổi ngủ chung miễn phí, tối đa 1 trẻ/phòng'],
        ['Ăn sáng mua thêm theo yêu cầu 180.000 VND/trẻ/lần, không cộng lại phần đã gồm'],
        ['Bữa tối bắt buộc 24/12/2027 tính một lần, 420.000 VND/người lớn'],
        ['Bữa tối bắt buộc 24/12/2027 tính một lần, 210.000 VND/trẻ từ đủ 6 đến dưới 12 tuổi'],
        ['Bữa tối 24/12/2027 miễn dưới 6 tuổi, HB và AI đã gồm bữa tối này'],
        ['Bữa bắt buộc đêm 31/12/2027, chưa rõ đơn vị và số tiền'],
        ['HB gồm sáng và tối, AI trọn gói'],
        # Additional synthetic probes, never part of standard room totals.
        ['Trả trễ từ 12:00 đến trước 15:00 theo yêu cầu, 100.000 VND/giờ'],
        ['Miễn trả trễ nếu báo trước và được khách sạn xác nhận'],
    ]
    if ambiguous:
        rows[2][0] = rows[2][0].replace('đến dưới 12', 'đến 12')
    xml = ''
    for i, row in enumerate(rows, 1):
        cells = ''.join(f'<c r="{col}{i}" t="inlineStr"><is><t>{escape(text)}</t></is></c>'
                        for col, text in zip('ABCD', row) if text)
        xml += f'<row r="{i}">{cells}</row>'
    return package('xl', 'workbook.xml', {
        'workbook.xml': ('spreadsheetml.sheet.main', f'<workbook {ns}><sheets>'
                         '<sheet name="Meals" sheetId="1" r:id="rId1"/>'
                         '<sheet name="Test" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>'),
        'worksheets/sheet1.xml': ('spreadsheetml.worksheet', f'<worksheet {ns}><sheetData>{xml}</sheetData>'
                                  '<mergeCells count="1"><mergeCell ref="A1:D1"/></mergeCells></worksheet>'),
        'worksheets/sheet2.xml': ('spreadsheetml.worksheet', f'<worksheet {ns}>'
                                  '<cols><col min="2" max="2" hidden="1"/></cols><sheetData>'
                                  '<row r="1" hidden="1"><c r="A1" t="inlineStr"><is><t>Kiểm thử tiền cọc</t></is></c>'
                                  '<c r="B1" s="1"><f>1/10</f><v>0.1</v></c></row></sheetData></worksheet>'),
        'styles.xml': ('spreadsheetml.styles', f'<styleSheet {ns}><cellXfs count="2"><xf numFmtId="0"/>'
                       '<xf numFmtId="10" applyNumberFormat="1"/></cellXfs></styleSheet>'),
    }, [('worksheet', 'worksheets/sheet1.xml'), ('worksheet', 'worksheets/sheet2.xml'), ('styles', 'styles.xml')])


if __name__ == '__main__':
    opts = json.load(sys.stdin)
    print(json.dumps({'RATES.docx': word(), 'MEALS.xlsx': excel(opts.get('ambiguous'))}))
