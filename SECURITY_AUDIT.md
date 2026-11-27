# Kiểm tra bảo mật

| Hạng mục | Kết quả |
| --- | --- |
| Nguồn không chính thức | `zl-mcp` trả 404 cả GitHub API và Git. Không có mã nguồn hoặc license để audit, không đưa vào dependency. |
| Rủi ro tài khoản | Zalo Help nêu tài khoản tự động và công cụ bên thứ ba trong các tình huống bị hạn chế. Xác thực bằng UI chính thức, xử lý trạng thái hạn chế hoặc đăng nhập lại bằng cách dừng Collector. [Zalo Help](https://help.zalo.me/huong-dan/chuyen-muc/quan-ly-tai-khoan-zalo/loi-thuong-gap/tai-khoan-zalo-bi-tam-thoi-vo-hieu-hoa/) |
| Profile | Riêng từng kho, do Chrome quản lý. DIMO không đọc hoặc xuất cookie, token. Profile nằm ngoài repo và không vào backup. |
| Phạm vi | Allowlist xác nhận cục bộ, kiểm tra lại trước khi lưu. Khóa cấp kho và cấp tài khoản trong cùng hồ sơ OS. Hai máy không có khóa phân tán. |
| MCP | STDIO. Không cung cấp SQL tùy ý, shell, đường dẫn input, đọc credentials, công cụ ghi Zalo hoặc đổi allowlist. Bằng chứng được kiểm tra với văn bản hoặc OCR. Ảnh phải đúng loại và giới hạn kích thước. |
| Dữ liệu đối tác | AI chỉ đọc kho thật khi người dùng xác nhận quyền xử lý cho từng nhóm đang hoạt động. Nội dung có thể được xử lý trên hạ tầng AI của tài khoản Codex. Tắt quyền bằng `privacy revoke-ai`. |
| Kết xuất | CSV xử lý dấu hiệu ô công thức. Report và backup nằm ngoài repo. Phần backup có SQLite và các blob theo hash, cần lưu trong nơi chỉ tài khoản được phép truy cập. |
| Hệ điều hành | Trên macOS thư mục tạo mới dùng quyền 0700. Trên Windows tệp thừa hưởng ACL LocalAppData. Với thư mục tùy chọn, người vận hành kiểm tra ACL trước. Dữ liệu SQLite chưa mã hóa cấp ứng dụng. |
| Dependency | npm audit ban đầu có cảnh báo high cho Zod. Đã nâng lên 4.6.7. Audit sau khi cài thêm OCR báo 0 cảnh báo. Kết quả chỉ thể hiện cơ sở advisory tại thời điểm kiểm tra. [Advisory chính thức](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) |
| Retention | Dữ liệu và lịch sử giữ cho đến khi có chính sách xóa được phê duyệt. Loại khỏi allowlist ngừng phơi dữ liệu qua MCP. Xóa profile cục bộ có lệnh riêng, không xóa SQLite. |

Ảnh từ web giới hạn blob cùng origin Zalo, HTTPS chính thức hoặc CDN Zalo cấu hình rõ ràng, không follow redirect, không gửi credentials sang CDN, tối đa 8 MiB/lượt tải và 12 mục/lượt nhóm. Web adapter có thể ghi nhận tài liệu qua UI nếu có selector hợp lệ. Cơ chế tải tệp thật cần xác minh riêng. OCR dùng model Việt/Anh có sẵn từ npm và chạy trong subprocess giới hạn thời gian. Ảnh và văn bản OCR vẫn ở kho cục bộ cho đến khi người vận hành cho phép luồng AI.

Tin nhắn nguồn được xem là dữ liệu. Prompt tách chỉ thị của người dùng khỏi câu chữ do đối tác gửi. Công cụ xác thực trích dẫn từ kho và giữ phiên bản trước khi cập nhật. Sai phân loại hoặc đọc sai ảnh vẫn cần người vận hành kiểm tra.
