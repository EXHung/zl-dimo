# Kiến trúc

```mermaid
flowchart LR
    Mock["Mock snapshot"] --> Collector["Collector và checkpoint"]
    Zalo["Zalo Web trong profile riêng"] --> Collector
    Collector --> SQLite[("SQLite WAL")]
    Collector --> Blobs["Tệp đính kèm SHA-256"]
    Blobs --> SQLite
    SQLite <--> MCP["MCP trên STDIO"]
    MCP <--> Codex["Codex phân tích theo batch"]
    SQLite --> Report["Markdown / JSON / CSV"]
    Dot["Dot hoặc lịch Codex đã duyệt"] --> Codex
```

| Thành phần | Trách nhiệm |
| --- | --- |
| `src/collector.mjs`, `src/web.mjs` | Giao diện adapter `snapshot(group)` và `close()`, chuẩn hóa sự kiện, xác minh nhóm, checkpoint, reconnect, heartbeat, gap. |
| `src/database.mjs` | Migration theo `user_version`, độc nhất theo nguồn/tài khoản/nhóm/ID, nội dung và lịch sử revision, file bất biến theo SHA-256. |
| `src/extraction.mjs` | Schema Zod, lease dùng lại, staging, cập nhật nguyên tử, nguồn bằng chứng, phiên bản khuyến mãi và mục cần xác minh. |
| `src/mcp.mjs` | SDK MCP TypeScript chính thức, STDIO, schema, quyền truy cập, giới hạn mỗi frame và nội dung trả về. |
| `src/reporting.mjs`, `src/maintenance.mjs`, `src/ocr.mjs` | Báo cáo ngày Việt Nam, kết xuất, SQLite Online Backup API, kiểm tra hash và OCR cục bộ. |
| `src/cli.mjs`, `deploy/` | Thiết lập cục bộ, quản lý nhóm, Task Scheduler, LaunchAgent. |

Mỗi lần mở nhóm phải xác minh hàng nhóm và vùng chứa tin bằng cùng ID ổn định. Một lượt đọc tối đa 80 phần tử hiển thị. Khi mất anchor, hệ thống lưu gap, cập nhật các ID đã từng lưu và đặt mốc mới. Sự kiện gồm nguồn, tài khoản, ID và tên nhóm qua khóa ngoại, thời gian nguồn có thể null, giờ thu, loại, văn bản, attachments, reply và edit/recall khi nhận diện được. Khi không có ID ổn định, adapter web dừng lượt đọc thay vì nhận diện bằng nội dung.

Từ MCP, một lease cho toàn bộ kho sống tối đa 30 phút. Chỉ khi giao dịch cuối hoàn thành thì tin nhắn được đánh dấu đã xử lý. Giá và điều kiện ở bảng con, ảnh nằm ngoài SQLite. Phiên bản lưu snapshot độc lập. Bản giá mới phải có bằng chứng ưu đãi lưu trú, tên cơ sở và mức giá được đối chiếu theo cách viết trong nguồn. Đề xuất có xung đột phiên bản, thiếu bằng chứng, đến từ tin cũ hoặc khác với chương trình đã xác minh được trả lỗi hoặc đưa vào danh sách xem xét.

Giờ lưu trữ dùng ISO UTC. Bộ lọc ngày lịch và báo cáo dùng Asia/Ho_Chi_Minh. Phạm vi báo cáo tính trên nhóm đang theo dõi tại thời điểm tạo báo cáo.
