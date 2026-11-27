# Audit giao diện DIMO

Repo gốc dùng Node.js, SQLite, CLI và MCP. Không có framework frontend, framework CSS hay thư viện UI. Giao diện đã có là HTML thuần ở .local với CSS và JavaScript trong một tệp. Màu nền xám sáng, typography hệ thống, responsive và fixture minh họa đều thuộc bản đó.

| Mục cũ | Luồng | Phát hiện |
| --- | --- | --- |
| Ưu đãi phòng | Tìm, so giá, xem tin nguồn | Dữ liệu mẫu và trình bày cùng tệp |
| Tin đã quét | Mở nội dung và quay về ưu đãi | Nội dung mẫu chưa nối SQLite |
| Cần xác minh | Đánh dấu đã đối chiếu | Chỉ đổi trạng thái phiên trình duyệt |
| Hết hạn | Lưu trữ và khôi phục | Chưa dùng quy tắc hết hạn và lịch sử thực |
| Nhóm theo dõi | Tạm dừng và tiếp tục | Chưa gọi thao tác thực trên Collector |
| Báo cáo | CLI và MCP | Bản HTML chưa có màn hình báo cáo |
