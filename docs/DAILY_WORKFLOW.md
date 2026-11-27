# Vận hành hằng ngày

Sau cài đặt, xác minh Collector đã bật và MCP hiển thị trong Codex. Chạy yêu cầu tiếng Việt trong Codex kèm [prompt phân tích](../prompts/DAILY_EXTRACTION.md). Với kho live, người dùng phải xác nhận quyền xử lý của từng nhóm đang hoạt động bằng `privacy approve-ai --live --group ID --confirmed`.

| Nhu cầu | Công cụ |
| --- | --- |
| Xem tình trạng, nhóm còn thiếu | `get_system_status`, `list_monitored_groups`, `get_collection_gaps` |
| Tìm tin theo ngày, nhóm, cụm từ hoặc xem câu trả lời liên quan | `get_messages`, `search_messages`, `get_message_context` |
| Xem metadata tệp, OCR, ảnh | `get_message_attachments`, `run_attachment_ocr`, `get_attachment_image` |
| Xử lý từ batch tồn đọng gần nhất | `get_unprocessed_messages` → `submit_promotions` → `complete_processing_batch` |
| Xem chương trình theo điểm đến, giá, hạn đặt phòng | `get_promotions` và các bộ lọc `location`, `maxPrice`, `currency`, `expiresBy` |
| Kiểm tra điều kiện, đổi giá và trích dẫn | `get_promotion_history`, `get_message_revision` |
| Báo cáo theo ngày, tuần, nhóm hoặc khách sạn | `generate_daily_report` hoặc lệnh `report` |

Sử dụng `next_after` để tiếp tục trang. Thời gian đầu/cuối báo cáo là ngày Việt Nam. Ví dụ truy vấn trong Codex “Trong tuần này, giá Deluxe tại Phú Quốc thay đổi thế nào? Cho tôi giá trước, giá sau và nguồn.” So sánh hai phiên bản và xem ngày nguồn. Nếu công cụ báo gap, giữ cảnh báo trong bản trả lời.

Để xuất file cục bộ, dùng `node src/cli.mjs report --format md --save` hoặc thay `md` bằng `json` hoặc `csv`. Có thể thêm `--from`, `--through`, `--group`, `--property` và `--live`. CSV xuất bảng giá theo phiên bản. Markdown và JSON chứa báo cáo tóm tắt và cảnh báo.

Để OCR cục bộ với model Việt/Anh cài sẵn, dùng `node src/cli.mjs ocr --id ATTACHMENT_ID` hoặc `run_attachment_ocr` trong MCP. Kết quả truy xuất qua `get_message_attachments` nếu được phép. Ảnh không có OCR hoặc OCR dưới ngưỡng tin cậy cần xác minh trước khi dùng làm bằng chứng giá. Có thể dùng `get_attachment_image` khi client chấp nhận MCP image content.

Sau khi kiểm tra tin gốc, người vận hành có thể xác minh bản ghi bằng `node src/cli.mjs promotions verify --id ID --version N --confirmed`. Thay đổi mâu thuẫn từ AI được đưa vào danh sách xem xét, xem bằng `node src/cli.mjs promotions review`. Số đếm báo cáo thể hiện tin thu, lần xử lý revision, chương trình mới/thay đổi và mục review đã lập trong kỳ.

Nếu nhóm chuyên theo dõi một cơ sở, dùng `groups set-property --id ID --property NAME --alias ALIAS --location CITY --source-url HTTPS_URL --confirmed` để lưu tên chuẩn và nguồn công khai. MCP trả ánh xạ ở `metadata.property`. Tin nhắn vẫn cần bằng chứng xác nhận giá, đơn vị và chương trình.

Ưu đãi phần trăm có `conditions.discount_percent` và có thể chưa có giá phòng bằng tiền. Kỳ áp dụng chung nằm ở `conditions.offer_valid_from` và `conditions.offer_valid_through`. Giá tiệc hoặc dịch vụ khác cần giữ khỏi trường giá phòng.

Danh sách ưu đãi mặc định tự ẩn các chương trình đã qua ngày áp dụng hoặc hạn đặt phòng, lấy ngày đến trước theo giờ Việt Nam. Ngày cuối vẫn tính trong kỳ. Ưu đãi thiếu ngày giữ trạng thái theo nguồn.

- Xem các ưu đãi đã hết hạn bằng `node src/cli.mjs promotions list --live --status expired`. Trong MCP dùng `get_promotions` với `status: "expired"`.
- Dọn một mục hết hạn vào lưu trữ bằng `node src/cli.mjs promotions archive-expired --live --id ID --version N --confirmed`.
- Xem các mục đã lưu trữ bằng `node src/cli.mjs promotions list --live --archived`. Đưa mục trở lại bằng `node src/cli.mjs promotions restore-archived --live --id ID --confirmed`. Nếu ngày đã qua, mục trở lại danh sách hết hạn. Tin Zalo nguồn và lịch sử phiên bản vẫn tra được.

Kết quả quét tuần một lần có thể nhập từ tệp đã lọc bằng `node src/cli.mjs promotions import-weekly --live --file ABSOLUTE_PATH --confirmed` và xem bằng `node src/cli.mjs promotions weekly --live --through YYYY-MM-DD`. Bảng cục bộ này lưu mức ưu đãi và mốc nguồn đã rút gọn, không dùng chung phạm vi quyền với Collector hoặc MCP. Mục chưa có hạn chỉ được nhập khi được báo trong ngày cuối kỳ.
