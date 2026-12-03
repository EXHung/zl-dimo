# Roadmap DIMO Zalo Intelligence

| Hạng mục | Bằng chứng phát hành và phạm vi còn lại |
| --- | --- |
| Kho và chuẩn hóa | Kiểm thử migration SQLite, lọc giá, xử lý phiên bản, trùng lặp, lưu và khôi phục tệp bằng dữ liệu tổng hợp. |
| Zalo Web | Kiểm thử Chrome với DOM giả, phiên đăng nhập, xác thực nhóm, mốc quét, giới hạn lịch sử và phục hồi phiên. Mỗi người dùng tự đăng nhập và chọn nhóm. |
| Gmail | Kiểm thử xác minh hộp thư, hàng đợi quét nền, phân loại, giá tham khảo, lưu tệp và báo cáo. Mỗi người dùng tự cấu hình và đăng nhập. |
| Dashboard | Kiểm thử điều hướng, so sánh, thao tác quét, báo cáo, hướng dẫn lần đầu và màn hình hẹp trên Chrome. |
| AI-VISION | Commit `3faffaf` đạt 87/87 bài test Chrome trên Windows. [macOS 15.8.2 arm64](https://github.com/EXHung/zl-dimo/actions/runs/46171482173) đạt 86 bài test, bỏ qua 1 bài tích hợp agy do tạm khóa Gemini, Codex MCP smoke và 7/7 bước chỉ Codex qua shortcut. Codex chạy qua LaunchAgent và trả đúng giá 2.212.000 VND chỉ có trong ảnh tổng hợp. [Báo cáo](https://github.com/EXHung/zl-dimo/actions/runs/46171482173/artifacts/15274140847) xác nhận Gemini khóa và kho tạm đã được dọn. |
| Đồng bộ DIMO | Hợp đồng API bản 2 và 3: bảng giá có bằng chứng, link Google Maps, link album Google Drive và ảnh hạng phòng chờ DIMO duyệt. Kiểm thử bằng máy chủ DIMO giả, Google Drive giả và ảnh tổng hợp. Chưa nghiệm thu trên D5. |
| Vận hành | Kiểm thử Windows và MCP bằng dữ liệu tổng hợp. Triển khai trên máy macOS thật và lập lịch Dot chưa được nghiệm thu trong bản phát hành này. |

Dùng npm ci --ignore-scripts --no-fund và npm test để kiểm tra. Trên máy có Chrome, đặt biến DIMO_TEST_BROWSER=1 trước khi chạy npm test. Có thể kiểm tra Codex App Server bằng node tests/codex-smoke.mjs.

Chạy thử bằng dữ liệu mẫu hoặc thiết lập tài khoản của bạn theo [README](README.md).
