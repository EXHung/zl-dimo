# Roadmap DIMO Zalo Intelligence

| Hạng mục | Bằng chứng phát hành và phạm vi còn lại |
| --- | --- |
| Kho và chuẩn hóa | Kiểm thử migration SQLite, lọc giá, xử lý phiên bản, trùng lặp, lưu và khôi phục tệp bằng dữ liệu tổng hợp. |
| Zalo Web | Kiểm thử Chrome với DOM giả, phiên đăng nhập, xác thực nhóm, mốc quét, giới hạn lịch sử và phục hồi phiên. Mỗi người dùng tự đăng nhập và chọn nhóm. |
| Gmail | Kiểm thử xác minh hộp thư, hàng đợi quét nền, phân loại, giá tham khảo, lưu tệp và báo cáo. Mỗi người dùng tự cấu hình và đăng nhập. |
| Dashboard | Kiểm thử điều hướng, so sánh, thao tác quét, báo cáo, hướng dẫn lần đầu và màn hình hẹp trên Chrome. |
| AI-VISION | Bộ test Chrome trên Windows đạt 85/85. Luồng dùng dữ liệu tổng hợp qua shortcut đạt 7/7 trên Windows. Workflow thủ công kiểm tra trên runner Apple Silicon, phần Gemini và Codex cần secret API của repo. Bộ test Chrome đạt 85/85 trên [runner macOS 15.8.2 arm64](https://github.com/EXHung/zl-dimo/actions/runs/46162310208). Chưa chạy luồng AI trên macOS vì thiếu secret API. |
| Vận hành | Kiểm thử Windows và MCP bằng dữ liệu tổng hợp. Triển khai trên máy macOS thật và lập lịch Dot chưa được nghiệm thu trong bản phát hành này. |

Dùng npm ci --ignore-scripts --no-fund và npm test để kiểm tra. Trên máy có Chrome, đặt biến DIMO_TEST_BROWSER=1 trước khi chạy npm test. Có thể kiểm tra Codex App Server bằng node tests/codex-smoke.mjs.

Chạy thử bằng dữ liệu mẫu hoặc thiết lập tài khoản của bạn theo [README](README.md).
