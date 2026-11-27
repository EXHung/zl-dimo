# Dot và lịch phân tích

Tài liệu OpenAI xác nhận Dot có thể tạo local Codex task trên máy kết nối và duy trì lịch định kỳ. Máy phải online, kết nối, có ChatGPT desktop đang chạy và đăng nhập đúng account/workspace. Dot có quyền máy riêng. Tùy workspace, quản trị viên có thể giới hạn local access. Tác vụ cần quyền local không tự chuyển sang môi trường cloud khi máy offline. [Máy tính và ứng dụng của Dot](https://learn.chatgpt.com/docs/dots/computers-and-apps) · [Local computer access](https://learn.chatgpt.com/docs/enterprise/cloud-local-access) · [Lịch Dot](https://learn.chatgpt.com/docs/dots/tasks-and-memory)

## Kiểm chứng trước khi đặt lịch

1. Mở Dot trong desktop, vào Computers và cấp quyền đúng máy.
2. Đăng ký MCP bằng installer với kho synthetic trước. Chạy kiểm tra `codex mcp list` và mở task Codex.
3. Nhờ Dot tạo một task Codex cục bộ, mở đúng project, chạy kiểm tra MCP và phân tích fixture theo [prompt](../prompts/DAILY_EXTRACTION.md).
4. Đối chiếu ID task, máy, run trong SQLite, dữ liệu nguồn, phiên bản và báo cáo. Sau khi phê duyệt quyền xử lý từng nhóm, mới thử thao tác này với kho live.
5. Sau khi người dùng xác nhận giờ và nơi trả báo cáo, dùng [prompt lịch](../prompts/DOT_SCHEDULE.md). Kiểm tra lần thực thi đầu tiên, timeout, approval, quyền khi khóa màn hình và khi offline.

MCP đã được Codex App Server trên Windows gọi với cả kho synthetic và kho Zalo đã đăng ký. Dot tạo task, local access trên thiết bị này, khóa màn hình, giới hạn workspace và lần chạy định kỳ chưa live test. Chưa tạo lịch.

## Phương án dự phòng

Ưu tiên scheduled task của Codex trong desktop khi chức năng có trên tài khoản. Có thể dùng Codex CLI `codex exec` đã đăng nhập nếu môi trường và approval cho phép. Kiểm thử chế độ `--sandbox workspace-write` và quyền ghi đúng runtime directory cho MCP trước. Nếu quyền chưa đủ, dừng ở cảnh báo và hoàn thiện quyền phạm vi hẹp. Lần chạy sau lấy batch pending, xử lý tồn đọng một lần. Collector tiếp tục độc lập. [Scheduled tasks](https://learn.chatgpt.com/docs/automations) · [Non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode)
