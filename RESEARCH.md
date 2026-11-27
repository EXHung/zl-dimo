# Phase 0 · Nghiên cứu Collector

Ngày kiểm tra 26/11/2026. Máy hiện tại dùng Windows x64 build 26300, Intel Core i5-11400H, RAM hệ điều hành báo 31,7 GiB. Node 24.14.1, SQLite 3.51.2, Go 1.26.5, Chrome 158.0.8127.37, Git 2.51.2, Codex CLI 0.171.0-alpha.13.2 và Desktop 26.1120.6357.0. `py` có launcher nhưng không có interpreter đăng ký. Không thấy Tesseract trong PATH. `codex mcp list` trả danh sách trống trước khi triển khai.

Browser Use được cung cấp trong phiên này. Hai lần mở trang đăng nhập trong trình duyệt tích hợp thất bại ở khởi tạo sandbox. Web fetch công khai thấy tiêu đề đăng nhập Zalo. Developer Mode có CDP có kiểm soát theo tài liệu. Việc bật mode trên máy và khả năng cài extension tùy chỉnh vào trình duyệt tích hợp chưa được kiểm chứng. [Browser](https://learn.chatgpt.com/docs/browser)

| Tiêu chí | Extension MV3 | Playwright | Codex Browser Use | zl-mcp |
| --- | --- | --- | --- | --- |
| Độ phủ và nhiều nhóm | DOM của tab đang mở. Cần kiểm tra virtualization và chuyển nhóm | DOM đang hiển thị. Có thể tuần tự, cần ID ổn định và kiểm tra mất đoạn | Phù hợp kiểm tra DOM theo phiên | Không xác minh được |
| Đọc ảnh và tài liệu | Cần cơ chế chuyển byte từ browser và quyền nguồn | Có thể dùng ảnh được UI hiển thị. Tài liệu cần xác minh hành vi tải xuống | Dùng đối chiếu thủ công | Không xác minh được |
| Background và tài nguyên | Dùng Chrome đang chạy. Tab có thể bị discard. Worker có thể dừng | Một profile Chromium riêng, ưu tiên headless sau live test. Cần đo CPU/RAM | Phụ thuộc phiên Codex và quyền | Không xác minh được |
| Phiên và phục hồi | Phiên browser, cần xử lý reload và Native Messaging | Profile bền vững, chạy lại tiến trình, kiểm tra đăng nhập và checkpoint | Không dùng làm daemon | Không xác minh được |
| Ảnh hưởng đã đọc | Quan sát nhóm đang mở. Tự mở nhóm có thể đổi đã đọc | Có thể đổi đã đọc khi mở nhóm, cần duyệt trước | Cùng rủi ro nếu thao tác mở nhóm | Không xác minh được |
| Hệ điều hành và bảo trì | Windows/macOS, cần cài native host theo OS và theo dõi thay đổi DOM | Windows/macOS có chung mã. Thay đổi DOM đòi hỏi cập nhật adapter | Windows/macOS tùy khả năng phiên và chính sách | Không có nguồn để build |
| Rủi ro tài khoản và quyền | Tự động hóa trên giao diện chính thức vẫn có rủi ro. Giới hạn quyền theo origin | Tương tự. Profile độc lập, không dùng cookie token ngoài browser | Tương tự nếu tự động hóa. Dùng để chẩn đoán | Không đánh giá được xác thực hay lưu lượng |

Chrome có Native Messaging cho tiến trình bản địa, lifecycle MV3 và thuộc tính `discarded` của tab. Không có bằng chứng extension truy xuất tin nhắn của nhóm chưa mở chỉ qua DOM. [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) · [MV3 lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle) · [Tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs)

Playwright cung cấp persistent context và cảnh báo không tự động hóa profile Chrome dùng hằng ngày. Chọn Playwright làm ứng viên web, Mock làm nguồn chạy mặc định trong giai đoạn chưa duyệt live. Dùng cùng hợp đồng sự kiện và kiểm thử DOM giả lập trước. [Playwright](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)

OA OpenAPI cần cấp quyền cho ứng dụng. GMF là nhóm do OA tạo và quản lý. Tài liệu này không thiết lập quyền đọc những nhóm cá nhân mà DIMO hiện đang tham gia. [OA OpenAPI](https://oa.zalo.me/home/documents/guides/Khoi-tao-ung-dung-va-cap-quyen_117071366476220195) · [GMF](https://oa.zalo.me/home/documents/guides/quan-ly-nhom-gmf_1954166378348758227)

`zl-mcp` trả 404 qua web và GitHub API. Lần `git ls-remote` có kết nối trả `Repository not found`. Không có commit hash để clone hoặc audit. Xác thực, zcago, telemetry, lưu lượng, lưu ảnh, license, kiểm tra lỗ hổng và khả năng build đều BLOCKED vì chưa có mã nguồn. [Repository được chỉ định](https://github.com/skosovsky/zl-mcp)

Zalo liệt kê công cụ bên thứ ba và hoạt động tự động bất thường trong các trường hợp tài khoản có thể bị vô hiệu hóa. Live PoC cần sự đồng ý về tài khoản, một nhóm và tác động đã đọc. Không có số liệu về CPU, RAM hay độ bao phủ Zalo thật tại giai đoạn nghiên cứu. [Zalo Help](https://help.zalo.me/huong-dan/chuyen-muc/quan-ly-tai-khoan-zalo/loi-thuong-gap/tai-khoan-zalo-bi-tam-thoi-vo-hieu-hoa/)

## OCR

Apple Vision cung cấp nhận dạng chữ cục bộ trên macOS. Windows.Media.Ocr có `RecognizeAsync` và phụ thuộc ngôn ngữ của hệ điều hành. DIMO dùng Tesseract.js với gói dữ liệu Việt/Anh do npm cài sẵn để có cùng một luồng OCR và không cần tải model trong quá trình chạy. Kiểm thử Windows đọc được giá từ ảnh bảng giá synthetic. Một ảnh PoC được đọc trong bộ nhớ và có chữ, chưa có mức giá kiểm chứng được từ ảnh mẫu. [Apple Vision](https://developer.apple.com/documentation/vision/recognizing-text-in-images) · [Windows OCR](https://learn.microsoft.com/en-us/uwp/api/windows.media.ocr.ocrengine) · [Tesseract.js](https://github.com/naptha/tesseract.js) · [Language data](https://github.com/naptha/tessdata)

## PoC đã xác minh

Sau QR đăng nhập do người dùng thực hiện, Chrome headless mở lại đúng phiên và phát hiện duy nhất nhóm thử nghiệm theo tên. Sidebar dùng `anim-data-id` riêng từng nhóm. `data-id` ở cùng phần tử chủ yếu mô tả thành phần giao diện. Vùng tin được đối chiếu theo row đã chọn, tiêu đề và group ID hậu tố `data-qid`. Tại thời điểm kiểm tra, DOM có 14 mục có ID riêng, gồm 2 tin văn bản và 12 ảnh album. 6 mục có giờ phù hợp với đồng hồ giao diện. Một ảnh blob cùng origin đọc được vào bộ nhớ. Chưa quan sát được tác động đã đọc vì mẫu không có badge chưa đọc trước khi mở, nên cơ chế vẫn yêu cầu người dùng duyệt khả năng đổi trạng thái.
