"""Pass B. stdin contains only the two original OOXML byte streams. No access to pass A."""
from base64 import b64decode
from datetime import datetime
from io import BytesIO
import json
import re
import sys
from xml.etree import ElementTree as xml
from zipfile import ZipFile

docs = json.load(sys.stdin)
zones, claims, counts = [], [], {}


def iso(s):
    return datetime.strptime(s, '%d/%m/%Y').date().isoformat()


def region(source, addr, text, **extra):
    z = dict(source=source, loc=addr, excerpt=text, state='READ', page=None, **extra)
    zones.append(z)
    return z


def claim(z, hotel, role, kind, *, amount=None, **more):
    raw = amount
    if raw and not re.fullmatch(r'\d{1,3}(?:\.\d{3})+', raw):
        z.update(state='PARTIAL', reason='Chưa rõ cách viết tiền hoặc hệ số')
        return
    claims.append(dict(source=z['source'], loc=z['loc'], excerpt=z['excerpt'], hotel=hotel, role=role,
                       kind=kind, raw=raw, amount=int(raw.replace('.', '')) if raw else None,
                       multiplier=1 if raw else None, channel='TA', **more))
    counts[role] = counts.get(role, 0) + 1


def word(doc):
    def text(node):
        return ''.join(t.text or '' for t in node.iterfind('.//{*}t'))

    for part in doc.namelist():
        if re.search(r'/(?:header|footer|footnotes|endnotes|comments)\d*\.xml$', part):
            for i, p in enumerate(xml.fromstring(doc.read(part)).iterfind('.//{*}p'), 1):
                region('RATES', part+'#'+str(i), text(p), purpose='Ngữ cảnh và loại trừ kênh')
    body = xml.fromstring(doc.read('word/document.xml')).find('{*}body')
    para = tables = 0
    for block in body:
        if block.tag.endswith('}p') and text(block):
            para += 1
            p = region('RATES', f'P{para}', text(block))
            if para == 1:
                sites = re.findall(r'DEMO_\w', text(block))
                if 'VND/phòng/đêm' not in text(block) or '2 người lớn' not in text(block):
                    p.update(state='PARTIAL', reason='Thiếu căn cứ đơn vị hoặc số khách')
            if text(block) == 'BB gồm ăn sáng, VAT và phí phục vụ':
                for site in sites:
                    claim(p, site, 'TAX', 'POLICY', policy='TAX_SERVICE', includes=['BREAKFAST', 'VAT', 'SERVICE'])
            elif 'phụ lục' in text(block):
                p['references'] = re.findall(r'(DEMO_\w) xem phụ lục (\w+)', text(block))
            elif para != 1:
                p.update(state='PARTIAL', reason='Đoạn ngoài mẫu, cần xác minh điều kiện hoặc quyền lợi')
            continue
        if not block.tag.endswith('}tbl'):
            continue
        tables += 1
        for i, row in enumerate(block.findall('{*}tr'), 1):
            cells = [text(c) for c in row.findall('{*}tc')]
            if i == 1:
                headers = cells
                if headers != ['Cơ sở', 'Phòng', 'Gói', 'Từ', 'Đến hết', 'TA', 'Trực tiếp']:
                    region('RATES', f'T{tables}', text(row), reason='Đổi bố cục hoặc kênh')['state'] = 'PARTIAL'
            for j, value in enumerate(cells):
                loc = f'T{tables}!{chr(65+j)}{i}'
                z = region('RATES', loc, value, header=headers[j], row=cells[:5], rowText=' | '.join(cells))
                if i == 1 or headers[j] not in ('Trực tiếp', 'TA'):
                    continue
                if headers[j] == 'Trực tiếp':
                    z.update(state='EXCLUDED', reason='Cột trực tiếp, kênh ngoài TA')
                else:
                    if cells[0] not in sites or cells[2] != 'BB':
                        z.update(state='PARTIAL', reason='Chưa rõ phạm vi cơ sở hoặc gói')
                        continue
                    claim(z, cells[0], 'ROOM', 'ROOM_RATE', amount=value, room=cells[1], plan=cells[2],
                          start=iso(cells[3]), end=iso(cells[4]), per='ROOM', cycle='NIGHT', unit='ROOM_NIGHT',
                          boundaries='[start,end]', rowText=z['rowText'], adults=2, includes=['BREAKFAST','VAT','SERVICE'],
                          evidence=['P1', 'P2', 'T1!F1', loc])


def excel(doc):
    wb = xml.fromstring(doc.read('xl/workbook.xml'))
    paths = {r.get('Id'): r.get('Target') for r in xml.fromstring(doc.read('xl/_rels/workbook.xml.rels'))}
    styles = xml.fromstring(doc.read('xl/styles.xml')).find('{*}cellXfs')
    for sheet in wb.iterfind('.//{*}sheet'):
        tab = sheet.get('name')
        part = paths[sheet.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id')]
        tree = xml.fromstring(doc.read('xl/'+part))
        meta = region('MEALS', tab, tab, merged=[e.get('ref') for e in tree.iterfind('.//{*}mergeCell')],
                      hidden=sheet.get('state') == 'hidden',
                      hiddenRows=[r.get('r') for r in tree.iterfind('.//{*}row') if r.get('hidden') == '1'],
                      hiddenCols=[[c.get('min'), c.get('max')] for c in tree.iterfind('.//{*}col') if c.get('hidden') == '1'])
        cells = {}
        for c in tree.iterfind('.//{*}c'):
            addr = c.get('r')
            value = ''.join(t.text for t in c.iterfind('.//{*}t')) or c.findtext('{*}v')
            z = region('MEALS', tab+'!'+addr, value, formula=c.findtext('{*}f'),
                       percent=styles[int(c.get('s', 0))].get('numFmtId') in ('9','10'))
            cells[addr] = z
            if tab == 'Test':
                z.update(state='EXCLUDED', reason='Thử định dạng cọc, không phải phí lưu trú')
        if tab != 'Meals':
            continue
        site, channel, room, validity, currency, version = cells['A1']['excerpt'].split(' | ')
        start, end = map(iso, validity.split(' đến hết '))
        meta.update(hotel=site, channel=channel, room=room, start=start, end=end, version=version)
        if channel != 'TA' or currency != 'VND' or version != 'MEALS v1':
            meta.update(state='PARTIAL', reason='Sai kênh, đơn vị hoặc phiên bản phụ lục')
            continue
        for addr, z in cells.items():
            col, row = addr[0], int(addr[1:])
            s = z['excerpt']
            if row <= 2 or (col == 'A' and row in (3, 4)):
                continue
            scope = dict(room=room, start=start, end=end, boundaries='[start,end]')
            if col != 'A':
                plan = cells[col+'2']['excerpt']
                label = cells['A'+str(row)]['excerpt']
                z.update(header=plan, row=label)
                child = 'trẻ/đêm' in label
                if (child and not re.fullmatch(r'Ngủ chung từ đủ 6 đến dưới 12 tuổi, tối đa 1 trẻ/phòng, gồm ăn sáng, VND/trẻ/đêm', label)
                        or not child and label != 'Cộng vào BB, VND/phòng/đêm'):
                    z.update(state='PARTIAL', reason='Chưa rõ biên tuổi, bố trí hoặc đơn vị')
                    continue
                details = dict(age=[6,12], ageBounds='[)', bed='SHARED', limit=1, includes=['BREAKFAST'],
                               excludesDuplicate=['EXTRA_BREAKFAST_SAME_CHILD_NIGHT']) if child else dict(base='BB')
                claim(z, site, 'CHILD' if child else 'UPGRADE', 'CHARGE', amount=s, plan=plan,
                      charge='CHILD_CHARGE' if child else 'MEAL_SUPPLEMENT',
                      per='CHILD' if child else 'ROOM', cycle='NIGHT',
                      unit='PER_PERSON_PER_NIGHT' if child else 'PER_ROOM_PER_NIGHT',
                      evidence=['Meals!A1', 'Meals!'+col+'2', 'Meals!A'+str(row), z['loc']], **details, **scope)
                continue
            price = re.search(r'\b\d{1,3}(?:\.\d{3})+\b', s)
            date = re.search(r'\d\d/\d\d/\d{4}', s)
            if date:
                scope['event'] = iso(date.group())
            money = price.group() if price else None
            if s == 'Dưới 6 tuổi ngủ chung miễn phí, tối đa 1 trẻ/phòng':
                claim(z, site, 'FREE_CHILD', 'POLICY', policy='CHILD', age=[None,6], ageBounds='[)',
                      bed='SHARED', limit=1, free=True, **scope)
            elif 'mua thêm theo yêu cầu' in s and 'VND/trẻ/lần' in s and money:
                claim(z, site, 'EXTRA_BREAKFAST', 'CHARGE', amount=money, charge='MEAL_SUPPLEMENT', per='CHILD',
                      cycle='REQUEST', optional=True, unit='UNSPECIFIED', **scope)
            elif 'tính một lần' in s and 'bắt buộc' in s and date and money and (
                    'VND/người lớn' in s or 'VND/trẻ từ đủ 6 đến dưới 12 tuổi' in s):
                adult = 'người lớn' in s
                claim(z, site, 'DINNER_ADULT' if adult else 'DINNER_CHILD', 'CHARGE', amount=money,
                      charge='FESTIVAL_ADDITIVE', per='ADULT' if adult else 'CHILD', cycle='EVENT', mandatory=True,
                      age=None if adult else [6,12], ageBounds=None if adult else '[)', unit='UNSPECIFIED',
                      unless='DINNER_EXCEPTION', **scope)
            elif 'miễn dưới 6 tuổi, HB và AI đã gồm' in s and date:
                claim(z, site, 'DINNER_EXCEPTION', 'POLICY', policy='INCLUSION', plans=['HB','AI'], freeBelow=6,
                      appliesTo=['DINNER_ADULT','DINNER_CHILD'], **scope)
            elif 'chưa rõ' in s and date and 'bắt buộc' in s:
                claim(z, site, 'EVE', 'CHARGE', charge='FESTIVAL_ADDITIVE', unit='UNSPECIFIED', per=None,
                      cycle=None, mandatory=True, reason='Thiếu đơn vị và số tiền bữa bắt buộc', **scope)
            elif 'AI trọn gói' in s:
                claim(z, site, 'PLANS', 'POLICY', policy='INCLUSION', plans=['HB', 'AI'], **scope)
            elif 'VND/giờ' in s and 'từ 12:00 đến trước 15:00' in s and money:
                claim(z, site, 'LATE', 'CHARGE', amount=money, charge='LATE_CHECKOUT', unit='UNSPECIFIED', per='HOUR',
                      time=['12:00','15:00'], timeBounds='[)', unless='WAIVER', optional=True, **scope)
            elif s == 'Miễn trả trễ nếu báo trước và được khách sạn xác nhận':
                claim(z, site, 'WAIVER', 'POLICY', policy='LATE_CHECK_OUT', requires=['NOTICE','CONFIRMED'],
                      appliesTo=['LATE'], **scope)
            else:
                z.update(state='PARTIAL', reason='Chưa hiểu điều khoản, cần người đọc')


for filename, data in docs.items():
    with ZipFile(BytesIO(b64decode(data))) as src:
        if filename.endswith('.docx'):
            word(src)
        elif filename.endswith('.xlsx'):
            excel(src)
print(json.dumps(dict(zones=zones, claims=claims, counts=counts)))
