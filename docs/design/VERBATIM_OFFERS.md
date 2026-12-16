# Thiết kế: Bài ưu đãi nguyên văn (zl-dimo → DIMO web)

Trạng thái: phía zl-dimo đã triển khai trên nhánh `offer-posts` (chưa gộp `main`); phía web DIMO chưa làm. Áp dụng cho zl-dimo và web DIMO (API tích hợp v1, phần mới `offer-posts`).

## 1. Mục tiêu

Khi đối tác gửi một **ưu đãi**, không phải giá TA, giá net hay giá hợp đồng, hệ thống làm các việc sau:

1. Lưu **nguyên văn** bài gửi: toàn bộ chữ, ảnh và tệp đính kèm, đúng thứ tự, không sửa chữ.
2. Đẩy bài lên mục **Ưu đãi** của web DIMO qua API.
3. Web hiển thị bài như lúc đối tác gửi. Phần thêm duy nhất là dòng **nguồn**: kênh, nhóm hoặc người gửi, thời điểm gửi.
4. **Không cần người duyệt từng bài**, vì bài là bản sao nguyên văn. Vì vậy hệ thống cần các chốt tự động ở mục 4, và DIMO giữ quyền ẩn bài sau khi đăng.

**Từ ngày 11/12/2026 theo yêu cầu của DIMO, đây là đường duy nhất cho ưu đãi.** Bước trích xuất ưu đãi thành `promotions` đã tắt: MCP `submit_promotions` không nhận `promotions`, và `POST /sync/push` luôn gửi `promotions` rỗng. Khách sạn, hợp đồng và bảng giá trong `/sync/push` giữ như cũ. Ưu đãi có cấu trúc đã lưu trước đó vẫn xem được trên máy nhưng không gửi lại.

## 2. Hiện trạng

| Phần | Hiện có | Còn thiếu |
| --- | --- | --- |
| Tin Zalo | `messages.body` nguyên văn, `sender`, `sent_at`, `revision`, `edited`, `recalled`; khóa `message_key` | Chưa có khái niệm "một bài" gồm nhiều tin liên tiếp (chữ + album ảnh + tệp) |
| Tệp đính kèm | `attachments` + blob theo SHA-256 (`saveBlob`), `download_status` | Chưa gom vào bài và chưa đẩy lên DIMO |
| Phân loại | `kind`: `promotion`, `rate_sheet`, `price_update`…; giá TA đi `save_rate_sheet` | Chưa có nhãn ở cấp bài và chốt chặn giá TA trước khi đăng công khai |
| Đẩy DIMO | `promotions[]` với `sources[].excerpt` ≤ 380 ký tự, che số điện thoại, DIMO duyệt | Chưa có chữ đầy đủ, ảnh, tệp, và chưa có luồng không duyệt |

## 3. Khái niệm "bài ưu đãi" (offer post)

Một bài là **chuỗi tin liên tiếp của cùng một người gửi trong cùng một hội thoại**:

- Tin sau cách tin trước không quá 10 phút (có thể chỉnh), và chưa có người khác chen vào.
- Có thể gồm chữ, album ảnh (nhiều ảnh trong một lần gửi) và tệp (PDF, DOCX…).
- AI chốt ranh giới bài trong lúc xử lý batch. Ví dụ: hai ưu đãi của hai khách sạn gửi liền nhau thì tách làm hai bài; một câu "ok anh" chen giữa thì bỏ ra khỏi bài.
- Bài có thể nhắc 0, 1 hoặc nhiều khách sạn. Việc gắn khách sạn chỉ là gợi ý, **không chặn việc đăng**, khác với ưu đãi có cấu trúc vốn bắt buộc có `hotel_ref`.

Định danh và chống trùng, giữ đúng các khóa hiện có:

- `post_key` = `sha256(group_id + message_key của tin đầu)`, dùng làm `external_id` gửi DIMO: `zlpost:<post_key 24 ký tự>`.
- `content_sha256` = SHA-256 của chữ (chuẩn hóa xuống dòng `\n`) nối với danh sách SHA-256 của ảnh và tệp theo thứ tự. Cùng một bài được chuyển tiếp sang nhóm khác sẽ có cùng `content_sha256`, nên DIMO gộp thành một bài với nhiều nguồn, không hiện trùng.
- Ảnh và tệp dùng lại SHA-256 của `attachments`. DIMO giữ mỗi tệp một lần theo SHA-256.

Vòng đời và trạng thái trên zl-dimo: xem mục 5.1.

## 4. Chốt tự động thay cho bước duyệt

Không có người duyệt, nên một bài **chỉ được đăng khi qua đủ các chốt sau**:

1. **Hội thoại được bật "Tự đăng ưu đãi nguyên văn lên DIMO".** Mặc định tắt. Người vận hành bật cho từng nhóm hoặc người trong dashboard, kèm tên hiển thị nguồn, ví dụ "Nhóm Sales Mẫu". zl-dimo lưu thời điểm bật (`enabled_at`). Điều này giữ nguyên tắc của AGENTS.md: chỉ hội thoại do người dùng xác nhận mới được xử lý, và dữ liệu đối tác chỉ đi khi đã có quyền.
2. **AI gắn nhãn `offer_post` với độ tin cậy từ 0,85 trở lên.** Các nhãn khác (`ta_rate`, `net_rate`, `contract_rate`, `rate_sheet`, `other`) không đăng.
3. **Chặn cứng giá đại lý, có hiệu lực cao hơn nhãn của AI.** Nếu chữ, tên tệp hoặc OCR của ảnh có dấu hiệu giá nội bộ, bài chuyển sang `blocked` và nằm ở danh sách "Bị chặn" trên dashboard. Người vận hành có thể bấm đăng thủ công. Dấu hiệu gồm: "giá net", "giá TA", "giá đại lý", "giá hợp đồng", "hoa hồng", "commission", "allotment", "không public", "không đăng", "nội bộ", "confidential", "chỉ gửi đại lý". Tệp Excel hoặc bảng giá theo hạng và mùa luôn đi đường `save_rate_sheet` và không bao giờ tự đăng.
4. **Cửa sổ chờ 15 phút** (có thể chỉnh) trước khi đăng. Cửa sổ này để kịp nhận việc đối tác sửa hay thu hồi tin, và để người vận hành bấm **Dừng đăng** nếu thấy sai. Đây là nút dừng, không phải bước duyệt.
5. **Đủ nội dung:** mọi ảnh và tệp của bài đã ở trạng thái `stored` và khớp SHA-256. Riêng tệp nằm ngoài danh sách loại cho phép (mục 6.4) thì bài vẫn đăng phần còn lại, kèm ghi chú.
6. **Nút dừng toàn cục** trong dashboard: tắt mọi lượt đăng mới ngay lập tức.

Sau khi đăng, các trường hợp sau dẫn tới việc **thu hồi**, tức là gọi DELETE lên DIMO:

- Đối tác thu hồi tin (`recalled`).
- Người vận hành bấm thu hồi.
- Đối tác sửa tin và nội dung mới bị chốt 2 hoặc 3 chặn (lý do `BLOCKED_AFTER_EDIT`).

Nếu đối tác **sửa** tin (`revision` tăng) và bài vẫn qua chốt, zl-dimo gửi bản mới với `version + 1`, ghi đè bản cũ. Tắt công tắc của nhóm không tự thu hồi bài đã đăng.

## 5. Thay đổi phía zl-dimo (đã làm, nhánh `offer-posts`)

### 5.1 Database: migration 12, chỉ thêm bảng mới

Hai bảng mới `offer_posts` và `offer_post_parts` (xem `src/database.mjs`). Không sửa bảng cũ và không thêm cột vào `promotions`, để bản cũ vẫn mở được kho sau khi gỡ hai bảng (test `zalo-recovery`).

- `offer_posts`: `post_key` (duy nhất), `group_id`, `sender`, `first_message_id`, `sent_at`, `selection` (id tin + ảnh/tệp bị loại), `text_verbatim`, `content_sha256`, `state`, `block_reason`, `forced_at`, nhãn AI (`ai_label`, `ai_confidence`, `ai_reason`, `ai_engine`), `hotel_hints`, `booking_to`, `stay_to`, `missing_parts`, `version`, `published_version`, `publish_after`, `dimo_post_id`, `dimo_state`, `hidden_reason`, `published_at`, `retracted_at`, `retract_reason`, `error_code`, `message`.
- `offer_post_parts`: từng phần theo thứ tự (`text`, `image`, `file`), trỏ tới `messages`/`attachments` của đúng `revision`, kèm `sha256`, `status` (`ok`, `missing`, `not_allowed`) và `dimo_media_id`.

Trạng thái:

```
ready ──(hết 15 phút)──→ published ──(đối tác sửa: version+1)──→ ready → published
  │ ▲                       │
  │ └── incomplete          └──(thu hồi / sửa thành giá TA)──→ retracting ──(DELETE xong)──→ retracted
  ├──→ blocked (lý do ở block_reason; Đăng thủ công → ready, bỏ qua cửa sổ chờ)
  └──→ stopped (người vận hành bấm Dừng đăng; Đăng thủ công → ready)
```

- `incomplete`: còn ảnh/tệp chưa tải. Sau 6 giờ tính từ lúc tạo bài thì chuyển `ready` và đăng phần đã có, ghi `missing_parts`.
- Bài chưa đăng mà bị thu hồi thì về thẳng `retracted`, không gọi DIMO.
- Bài DIMO từ chối (lỗi 4xx riêng của bài, ví dụ `TEXT_TOO_LONG`) chuyển `blocked` với lý do `DIMO:<mã>` và không tự gửi lại cho tới khi đối tác sửa tin hoặc người vận hành bấm Đăng thủ công. Tệp không đọc được trong kho cục bộ (nhóm tạm dừng, vượt 8 MB, hỏng) cũng vậy, với lý do `LOCAL:<mã>`.

Quyền tự đăng lưu trong `groups.metadata.offer_publish` và được giữ nguyên khi nhóm được ghi danh lại:

```json
"offer_publish": { "enabled": true, "label": "Nhóm Sales mẫu", "show_sender": true, "enabled_at": "…", "updated_at": "…" }
```

- Chỉ bật được khi nhóm đã duyệt đọc (`open_approved`). Rút quyền đọc thì coi như tắt.
- Tin gửi trước `enabled_at` không tự đăng (lý do `NOT_ENABLED`), chỉ đăng khi người vận hành bấm Đăng thủ công.
- Tắt công tắc không thu hồi bài đã đăng. Người vận hành thu hồi từng bài nếu cần.

Backup và restore giữ nguyên cấu trúc: hai bảng nằm trong `dimo.sqlite`, ảnh và tệp vẫn ở kho blob theo SHA-256. Nhật ký `logs/offer-posts.log` chỉ ghi id bài, phiên bản, kết quả và mã lỗi; không ghi chữ, khóa hay tên người.

### 5.2 MCP và prompt

- Không thêm công cụ mới: `submit_promotions` nhận thêm mảng `offer_posts` (tối đa 10 bài mỗi batch). Mỗi bài gồm:
  - `message_ids` (1–20 tin cùng người gửi, cách nhau ≤ 10 phút, cả bài ≤ 120 phút, ít nhất một tin thuộc batch);
  - `exclude_attachment_ids` (ảnh hoặc tệp không thuộc bài);
  - `label` (`offer_post`, `ta_rate`, `net_rate`, `contract_rate`, `rate_sheet`, `other`) và `confidence`;
  - `reason` ngắn, `hotel_hints` (tối đa 5), `booking_to`, `stay_to`.

  Công cụ **không nhận chữ do AI viết**: zl-dimo ghép `text_verbatim` từ `messages.body` (chỉ chuẩn hóa xuống dòng thành `\n`).
- `complete_processing_batch` lưu bài trong cùng giao dịch với trạng thái xử lý tin. Tin nằm trong bài được tính là có bằng chứng (`relevant`).
- Bài gửi lại có chung tin với bài đã có (ví dụ album ảnh tới ở batch sau) được gộp vào bài cũ.
- `prompts/DAILY_EXTRACTION.md` có mục "Bài ưu đãi nguyên văn".

### 5.3 Đăng và đồng bộ

`publishOfferPosts` (`src/offer-posts.mjs`) chạy trong tiến trình dashboard: sau mỗi lượt phân tích, 30 giây sau khi mở, rồi 5 phút một lần khi dashboard đang mở, và khi bấm **Đồng bộ ngay**. Lệnh `offers sync --confirmed` làm cùng việc từ dòng lệnh. Không đăng ký lịch chạy mới.

1. Dừng ngay nếu đang tạm dừng toàn cục, hoặc khóa DIMO chưa có quyền `offers:publish`.
2. Dựng lại mọi bài đang mở từ tin hiện tại (sửa, thu hồi, ảnh tải muộn, công tắc, hạn).
3. Gửi `DELETE` cho các bài `retracting`.
4. Với bài `ready` đã hết cửa sổ chờ: tải từng ảnh và tệp lên `POST /offer-posts/media`, mỗi SHA-256 một lần và dùng lại `media_id` đã có; rồi `PUT /offer-posts/{external_id}`.
5. Lấy trạng thái theo `GET /offer-posts?updated_since=…`. Bài bị DIMO ẩn (`HIDDEN_BY_DIMO`) không được đăng lại.

Xử lý lỗi theo quy ước của luồng ảnh hạng phòng:

- **429:** chờ đúng `Retry-After`, tối đa 5 lần.
- **Lỗi mạng:** thử lại 3 lần với cùng nội dung.
- **5xx, lỗi khóa hoặc quyền, lỗi mạng sau khi đã thử lại:** dừng cả lượt, bài vẫn ở hàng chờ.
- **4xx khác:** chỉ chặn bài đó, ghi lý do `DIMO:<mã>`.
- **`MEDIA_NOT_FOUND`:** xóa `media_id` đã lưu để lượt sau tải lại.

### 5.4 Dashboard và dòng lệnh

- Trang **Bài ưu đãi** có các phần:
  - Đầu trang: trạng thái kết nối, quyền và lượt đồng bộ gần nhất; nút **Đồng bộ ngay** và **Tạm dừng / Tiếp tục tự đăng**.
  - Danh sách bài lọc theo trạng thái. Mỗi bài hiện chữ nguyên văn (escape, `pre-wrap`), ảnh và tệp, nguồn, người gửi, đồng hồ chờ, lý do chặn, cùng các nút **Dừng đăng**, **Đăng thủ công** và **Thu hồi** (bấm hai lần để xác nhận).
  - Danh sách nhóm đã duyệt đọc: công tắc **Tự đăng ưu đãi nguyên văn**, tên nguồn hiển thị trên DIMO và tùy chọn hiện người gửi.
- Dòng lệnh: `offers list|enable|disable|stop|publish|retract|pause|resume|sync`.

## 6. Hợp đồng API đề xuất cho web DIMO

Đường gốc là `/api/integrations/v1`. Cần quyền mới `offers:publish` (`GET /me` trả về trong `scopes`).

### 6.1 Tải ảnh và tệp

`POST /offer-posts/media`, dạng multipart:

| Trường | Bắt buộc | Ghi chú |
| --- | --- | --- |
| `file` | có | đúng byte gốc |
| `sha256` | có | SHA-256 của byte gửi; DIMO kiểm tra lại |
| `filename` | có | tên tệp gốc |

Kết quả `200` hoặc `201`: `{ "media_id": "...", "sha256": "...", "result": "STORED" | "EXISTING" }`.

### 6.2 Tạo hoặc cập nhật bài

`PUT /offer-posts/{external_id}`, dạng JSON:

```json
{
  "version": 1,
  "content_sha256": "…",
  "text": "🔥 KHÁCH SẠN MẪU ƯU ĐÃI THÁNG 12 🔥\nGiảm 20% hạng Deluxe…",
  "sent_at": "2026-12-03T09:12:00+07:00",
  "source": {
    "channel": "zalo",
    "conversation": "group",
    "label": "Nhóm Sales Mẫu",
    "sender_name": "Lan (Sales Mẫu)",
    "message_keys": ["…", "…"]
  },
  "media": [
    { "media_id": "m_1", "kind": "image", "order": 1 },
    { "media_id": "m_2", "kind": "file", "order": 2, "filename": "UuDai-T12.pdf" }
  ],
  "missing_parts": 0,
  "hotel_refs": ["prop:khach-san-mau--da-nang"],
  "booking_to": "2026-12-31",
  "stay_to": null,
  "expires_on": "2026-12-31"
}
```

Ghi chú về các trường:

- `conversation` nhận `group` hoặc `contact`. Trường `sender_name` có thể bỏ qua.
- `hotel_refs` có thể rỗng.
- `expires_on` luôn có: bằng `booking_to` nếu bài ghi hạn đặt, nếu không thì bằng ngày gửi cộng 30 ngày. DIMO lưu trữ bài sau ngày này.
- `text` và `sent_at` lấy nguyên từ tin; `sent_at` ở dạng ISO UTC.

Kết quả:

- `200`/`201` với `result` là một trong các giá trị:
  - `CREATED`, `UPDATED`, `UNCHANGED`;
  - `MERGED_SOURCE`: cùng `content_sha256` với một bài đã có, DIMO thêm nguồn vào bài đó.
- Kèm theo `post_id` và `state`.

Một `external_id` có `version` thấp hơn hoặc bằng bản DIMO đang có mà khác nội dung → `409 VERSION_CONFLICT`.

### 6.3 Thu hồi và trạng thái

- `DELETE /offer-posts/{external_id}?reason=RECALLED|OPERATOR|BLOCKED_AFTER_EDIT` → `state: RETRACTED`. Gọi lại với bài đã thu hồi hoặc không có thì DIMO trả `404`; zl-dimo coi như đã thu hồi. Bài biến mất khỏi web nhưng DIMO vẫn giữ để đối chiếu.
- `GET /offer-posts?updated_since=…` → `items[]`, mỗi mục có `external_id`, `version`, `state` (`VISIBLE`, `HIDDEN_BY_DIMO`, `EXPIRED`, `RETRACTED`), `hidden_reason`; kèm `server_time`.

### 6.4 Giới hạn và mã lỗi

| Hạng mục | Giới hạn đề xuất |
| --- | --- |
| Chữ | ≤ 20.000 ký tự, UTF-8, giữ nguyên xuống dòng và emoji |
| Số ảnh và tệp mỗi bài | ≤ 30 |
| Ảnh | JPEG, PNG, WebP, HEIC/HEIF (DIMO tự tạo bản xem JPEG); ≤ 15 MB |
| Tệp | PDF, DOCX, PPTX; ≤ 25 MB. zl-dimo không gửi bảng tính (XLSX, XLS, CSV, ODS): bài kèm bảng tính bị chặn vì thường là bảng giá TA. Không nhận HTML, SVG, tệp chạy được, tệp nén |

Mã lỗi:

- `SCOPE_MISSING`
- `MEDIA_NOT_FOUND`
- `MEDIA_TOO_LARGE`
- `MEDIA_TYPE_NOT_ALLOWED`
- `SHA256_MISMATCH`
- `TEXT_TOO_LONG`
- `VERSION_CONFLICT`
- `HIDDEN_BY_DIMO`: bài đã bị DIMO ẩn, không đăng lại.
- `RATE_LIMITED` (có `Retry-After`)
- `INTEGRATIONS_DISABLED`

### 6.5 Hiển thị trên web DIMO

**Người xem: chỉ nhân viên DIMO đã đăng nhập** (đã chốt). Mục này không mở cho khách hàng và không công khai ra ngoài: không có link chia sẻ công khai, không cho công cụ tìm kiếm lập chỉ mục. Ảnh và tệp chỉ tải được khi đã đăng nhập, qua đường dẫn có kiểm tra quyền. Vì người xem là nội bộ nên bài hiển thị **trọn vẹn, không che**, gồm cả số điện thoại, email và link liên hệ của sale đối tác. API không che gì; luồng ưu đãi có cấu trúc vẫn giữ việc che số điện thoại như hiện nay.

- Mục **Ưu đãi** có thẻ bài. Chữ hiển thị **đúng như gửi**: hiện như văn bản thô với `white-space: pre-wrap`, có escape HTML và không chạy markup. Link chỉ bấm được khi là `http/https`, và mở bằng `rel="noopener nofollow"`.
- Ảnh hiển thị theo đúng thứ tự và xem được ở kích thước lớn. Tệp hiển thị thành danh sách tải về, phục vụ với `Content-Disposition: attachment`, không mở trực tiếp.
- Dòng nguồn: `Nguồn: Zalo · Nhóm Sales Mẫu · Lan (Sales Mẫu) · 09:12 03/12/2026`. Nếu bài có nhiều nguồn: "Cũng được gửi ở: …".
- Nhãn: tên khách sạn khi có `hotel_refs`, "Hết hạn" sau `booking_to`, và "Nội dung gốc từ đối tác".
- Không có bước duyệt. Người quản trị DIMO có nút **Ẩn bài** kèm lý do, và lý do này trả về zl-dimo qua `hidden_reason`.

### 6.6 Hợp đồng DIMO bản 4 (migration 0039_offer_posts): các điểm zl-dimo đã sửa cho khớp

Nguồn: `ZL_DIMO_API_CONTRACT.md` §1.1, §1.2, §3.12–§3.15 và §4 phía DIMO. Hiện chỉ có trên D5; production chưa có.

- **Quyền:** khóa thiếu quyền nhận `403 SCOPE_DENIED`, khiến zl-dimo dừng cả lượt. Mỗi lượt đăng gọi `GET /me` trước để kiểm `offers:publish` và cập nhật danh sách quyền đã lưu.
- **HEIC:** DIMO không dựng được bản xem HEIC. zl-dimo đổi HEIC sang JPEG (Chrome, ffmpeg hoặc sips) trước khi gửi, và chỉ gửi HEIC gốc khi đổi không được.
- **Quét virus:** PDF, DOCX, PPTX và HEIC được quét trước khi DIMO trả `media_id` (khoảng 30 giây, có thể tới 180 giây). `POST /offer-posts/media` dùng thời gian chờ 210 giây.
- **Mã lỗi mới:**
  - `503 SCAN_UNAVAILABLE`, `507 STORAGE_FULL`, `500 STORAGE_ERROR`: dừng lượt, bài chờ lượt sau.
  - `422 MEDIA_INFECTED`, `MEDIA_TYPE_NOT_ALLOWED` (Office có macro, ActiveX, tệp nhúng, hoặc bảng tính), `MEDIA_TOO_LARGE`: chỉ bỏ tệp đó (phần có `status = rejected`). Bài vẫn đăng, tệp bị bỏ được đếm vào `missing_parts`. `content_sha256` và `version` không đổi.
  - `409 POST_RETRACTED`: bài chuyển `retracted`.
  - `404 POST_NOT_FOUND` khi `DELETE`: coi như đã thu hồi.
- **Kết quả tải tệp:** `201 STORED` hoặc `200 EXISTING`, có thêm `kind` (DIMO xác định theo byte). zl-dimo lưu `kind` này (`dimo_media_kind`) và dùng đúng nó trong `PUT`.
- **`content_sha256`:** DIMO không tính lại, nên zl-dimo đưa số phần không lấy được vào hash. Nhờ vậy hai bài khác nhau không bao giờ trùng hash.
- **Trạng thái:**
  - `GET /offer-posts` phân trang bằng `cursor` và `limit` (500), giữ cùng `updated_since` giữa các trang. Mốc lần sau là `server_time` của trang đầu. zl-dimo lưu `post_id` của từng bài.
  - Bài bị ẩn (`HIDDEN_BY_DIMO`) ở lại hàng chờ nhưng không được gửi. Khi DIMO trả lại `VISIBLE` (quản lý bấm "Hiện lại"), bản mới nhất được gửi ở lượt sau.
- **Kiểm tra chặt hơn:** `source.label` và `sender_name` được gộp về một dòng trước khi gửi. Thân `PUT` chỉ có các trường của hợp đồng.
- **Giới hạn tốc độ mỗi khóa:** `PUT`/`DELETE` 120, tải tệp 60, `GET` 60 yêu cầu/phút. Vượt giới hạn thì nhận 429; zl-dimo chờ đúng `Retry-After`.

## 7. Câu hỏi cần chốt

Đã chốt:

- **Người xem mục Ưu đãi là nhân viên DIMO** (ngày 3/12/2026). Bài hiển thị nguyên văn, không che liên hệ của đối tác, và mặc định hiện tên người gửi (`show_sender: true`). Người vận hành vẫn tắt được tên người gửi theo từng nhóm. Nếu sau này mở mục này cho khách hàng, phải chốt lại phần che liên hệ và tên người gửi trước khi mở.

- **Giá trị mặc định** (ngày 3/12/2026, dùng giá trị đề xuất):
  - cửa sổ chờ 15 phút;
  - ngưỡng độ tin cậy 0,85;
  - bài không ghi hạn được giữ 30 ngày (`expires_on`);
  - đối tác sửa tin thì cập nhật đè, chỉ giữ bản mới nhất trên web.

## 8. Kế hoạch triển khai

| Bước | Bên làm | Nội dung | Nghiệm thu |
| --- | --- | --- | --- |
| 1 | DIMO | Chốt hợp đồng `offer-posts` (mục 6) và các câu hỏi ở mục 7 | Tài liệu hợp đồng bản cuối |
| 2 | zl-dimo (đã làm) | Migration 12, `offer_posts` trong `submit_promotions`, ghép bài, chốt chặn, dashboard, CLI; DIMO giả trong test (`tests/offer-posts.test.mjs`) | Test: ranh giới bài, chặn giá TA, sửa và thu hồi tin, chống trùng theo SHA-256, backup/restore |
| 3 | DIMO | API trên D5 và thẻ bài trong mục Ưu đãi | Gọi API thủ công trên D5 |
| 4 | Cả hai | Nghiệm thu D5 bằng tin và ảnh giả do script tạo: bài chữ, bài album, bài có PDF, bài giá TA (phải bị chặn), sửa tin, thu hồi tin, chuyển tiếp sang nhóm thứ hai (gộp nguồn), DIMO ẩn bài | Báo cáo như bước 5 của ảnh hạng phòng |
| 5 | Người vận hành | Bật tự đăng cho từng nhóm thật đã đồng ý | Theo dõi tuần đầu ở tab Bài ưu đãi |
