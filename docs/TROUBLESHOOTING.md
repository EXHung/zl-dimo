# Xử lý sự cố

| Triệu chứng | Cách xử lý |
| --- | --- |
| `heartbeat_stale`, `retrying`, `OFFLINE` | Kiểm tra Internet, trạng thái tác vụ OS và collection gaps. Khi browser truy cập lại được, Collector kết nối lại trong thời gian backoff. |
| `LOGIN_REQUIRED` | Dừng tác vụ, dùng lệnh login, tự quét QR trong profile DIMO, đóng cửa sổ rồi chạy lại. |
| `ACCOUNT_RESTRICTED` | Giữ Collector dừng và dùng quy trình hỗ trợ chính thức của Zalo. |
| `ACCOUNT_MISMATCH` | Kiểm tra tài khoản đã đăng nhập và cấu hình ID. Mỗi kho thật gắn một tài khoản. |
| `WEB_SELECTORS_REQUIRED`, `WEB_LAYOUT_CHANGED` | Đối chiếu DOM dưới quyền đã duyệt và xác nhận lại bộ selector. Giữ Collector dừng nếu không xác minh được. |
| `GROUP_ID_MISMATCH`, `MESSAGE_ID_UNAVAILABLE` | Không sử dụng tên hoặc nội dung để suy đoán ID. Kiểm tra marker vùng tin và ID hàng tin. |
| `COLLECTOR_ALREADY_RUNNING` | Dừng tác vụ cùng profile/tài khoản, đóng cửa sổ login và đợi khóa SQLite được giải phóng. |
| `PARTNER_AI_APPROVAL_REQUIRED` | Kiểm tra quyền xử lý với từng đối tác và quyết định nhóm nào có thể gửi nội dung vào Codex. |
| `BATCH_MESSAGE_CHANGED` | Tin đã sửa hoặc nhóm thay đổi trạng thái. Gọi lại `get_unprocessed_messages` để claim revision hiện tại. |
| `BATCH_NOT_STAGED` | Xem lại trạng thái lease. Nếu đã hết hạn, lấy batch mới. |
| `OCR_FAILED`, `OCR_TIMEOUT` | Kiểm tra ảnh và gói phụ thuộc bằng `npm ci --ignore-scripts --no-fund`. Chọn ảnh đủ rõ trước khi dựa trên OCR. |
| MCP không xuất hiện | Kiểm tra `codex mcp list`, đường dẫn Node và CLI tuyệt đối, rồi mở lại Codex. |
| SQLite báo lỗi | Dừng Collector, kiểm tra `doctor` và restore vào thư mục mới nếu cần. |
