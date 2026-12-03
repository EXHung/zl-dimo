# DIMO Zalo Intelligence

Hệ thống cục bộ thu thập và lưu tin nhắn từ nhóm được duyệt. Codex dùng MCP để đọc tin, chuẩn hóa chương trình khuyến mãi thành dữ liệu có nguồn và tạo báo cáo theo giờ Việt Nam.

**Trạng thái** · Bộ lõi đã qua kiểm thử tổng hợp trên Windows. Collector nền hỗ trợ nhiều nhóm Zalo đã được duyệt. Xem phạm vi đang theo dõi trong dashboard và tiến độ kiểm thử trong [ROADMAP.md](ROADMAP.md).

## Cài đặt

Xem [cách cài và tạo shortcut trên Windows và macOS](docs/CROSS_PLATFORM.md). Nếu giao việc cài trên máy Mac cho agent, gửi repo này và yêu cầu agent làm theo [quy trình cài, kiểm tra và bàn giao](docs/CROSS_PLATFORM.md#dành-cho-agent-cài-macos). Khi agent báo đã kiểm tra xong, ra Desktop và bấm đúp **Dimo Travel**.

## Thiết lập lần đầu

Bản clone tạo kho cục bộ trống. Cần Node.js 24.14 trở lên thuộc dòng 24.x và Google Chrome.

```sh
git clone https://github.com/EXHung/zl-dimo.git
cd zl-dimo
npm ci --ignore-scripts --no-fund
```

- **Zalo**. Chạy `node src/cli.mjs login --live --confirmed`, quét QR trong Chrome riêng rồi đóng cửa sổ. Thêm từng nhóm bạn đồng ý cho hệ thống đọc bằng `node src/cli.mjs groups enroll --live --name "Tên nhóm của bạn" --confirmed --approve-read`. Bước này thiết lập tài khoản Zalo và cấu hình Collector cho kho mới. Để bật quét nền, làm theo hướng dẫn live cho [Windows và macOS](docs/CROSS_PLATFORM.md). Trên macOS, dashboard giữ Chrome DIMO nên thêm nhóm bằng **Quét nhóm** ngay trong dashboard. Lệnh `groups enroll` chỉ chạy được khi dashboard đã đóng.
- **Gmail**. Chạy `node src/cli.mjs mail account --live --account you@example.com --confirmed` với địa chỉ của bạn. Chạy `node src/cli.mjs mail open --live` và tự đăng nhập trong Chrome riêng. Đóng cửa sổ Gmail DIMO, rồi xác minh bằng `node src/cli.mjs mail check --live`.
- **Dashboard**. Chạy `node src/cli.mjs dashboard --live` và mở liên kết cục bộ được in trong Terminal. Giữ cửa sổ Terminal mở khi dùng dashboard.

## Chạy thử

Cần Node.js 24.14 trở lên thuộc nhánh 24.x. Kiểm thử headless cần Chrome. npm cài OCR cục bộ cùng dữ liệu tiếng Việt và tiếng Anh.

```sh
npm ci --ignore-scripts --no-fund
node src/cli.mjs setup
node src/cli.mjs groups add --id demo-hotel --name "Khach san Mau" --supplier "Nha cung cap Mau" --confirmed
node src/cli.mjs collect --once --fixture tests/fixtures/mock-initial.json
node src/cli.mjs collect --once --fixture tests/fixtures/mock-next.json
node src/cli.mjs messages list --term "deluxe"
node src/cli.mjs report --format md
npm test
```

Lần thu đầu tiên đặt checkpoint theo tin cuối đang thấy. Lần thứ hai đọc tin mới trong nhóm demo đã chọn. Có thể dùng `--data-dir` với một thư mục tuyệt đối nằm ngoài repo để chạy thử độc lập.

## Dashboard quản lý ưu đãi

Chạy `node src/cli.mjs dashboard --live` để mở kho dữ liệu đã quét, hoặc bỏ `--live` để dùng kho thử nghiệm đã thiết lập. Mở liên kết riêng được in trong Terminal và giữ lệnh chạy trong lúc sử dụng. Dùng `Ctrl+C` để dừng dashboard. Liên kết chỉ hoạt động trên máy chạy lệnh.

Tại **Ưu đãi phòng**, chọn hai ưu đãi của cùng một khách sạn từ hai nhà cung cấp để đối chiếu giá và điều kiện. Dùng **Xem nguồn** để đọc tin đã lưu và **Hết hạn** để quản lý mục lưu trữ. [Tài liệu giao diện](docs/ui/UI_REDESIGN_REPORT.md)

Tại **Giá TA**, mở bảng giá đối tác, chính sách và kết quả đối chiếu theo từng cơ sở. Dùng **Thêm nguồn giá** để lưu link Google Sheets và các tên thường gặp. Trong lượt phân tích, AI tìm nguồn bằng `find_rate_sources`, đọc tab hiện hành và lưu kết quả bằng `save_rate_comparison`. Mỗi kết quả giữ giá hai bên, vùng ô và thời điểm tra cứu.

Giá và ưu đãi nhận qua mail dùng chung dashboard. DIMO giữ bản gốc theo mã tệp và SHA-256, liên kết với email và bản ghi chuẩn hóa. Xem [quy trình nhập mail](prompts/SUPPLIER_MAIL_INTAKE.md).

Shortcut **Dimo Travel** ở chế độ live và lệnh `node src/cli.mjs mail open --live` dùng chung profile Chrome công việc của DIMO. Đăng nhập Gmail công việc một lần trong cửa sổ đó. Profile nằm ở `work-browser-profile` trong kho live, tách khỏi Chrome cá nhân và profile Zalo của Collector.

Bước đầu tiên của **Kiểm tra hệ thống** là **Môi trường máy**. Bước này kiểm tra các mục sau:

- phiên bản Node.js và thư viện DIMO;
- Google Chrome;
- Codex CLI và Gemini (lệnh `agy`);
- thư mục dữ liệu và dung lượng trống;
- ở chế độ live: tác vụ quét nền Zalo và cấu hình Zalo Web.

Phải có ít nhất một trong hai công cụ phân tích. Trên macOS, Gemini (lệnh `agy`) đang tạm khóa nên bắt buộc có Codex CLI. Trên Windows, Gemini vẫn dùng bình thường. Mục nào cài được bằng lệnh có nút **Cài**. Bấm nút sẽ hiện lệnh chính thức để xác nhận, rồi mở một cửa sổ PowerShell (Windows) hoặc Terminal (macOS) chạy lệnh đó:

- Codex CLI: `npm install -g @openai/codex`.
- Gemini trên Windows: `irm https://antigravity.google/cli/install.ps1 | iex`.
- Gemini trên macOS: `curl -fsSL https://antigravity.google/cli/install.sh | bash`.
- Thư viện DIMO: `npm ci --ignore-scripts --no-fund`.

Cài xong, quay lại bấm **Thử lại**. DIMO tìm công cụ cả ở vị trí cài mặc định, nên không cần khởi động lại dashboard. Chỉ dữ liệu thật mới mở được cửa sổ cài đặt.

Trong **Kiểm tra hệ thống**, bước **Đăng nhập Gmail** xác minh địa chỉ hộp thư đã cấu hình bằng giao diện Gmail trong Chrome DIMO. Có thể chạy riêng `node src/cli.mjs mail check --live`. Gmail lỗi vẫn có thể dùng luồng Zalo theo điều kiện kiểm tra Zalo và AI hiện có. Chỉ bắt đầu quét Gmail sau khi bước xác minh đúng hộp thư đã đạt.

Dashboard mở mặc định ở **Thao tác** (mục đầu tiên). Khối **Thông báo ưu đãi hôm nay** ở đầu trang soạn sẵn tin về các ưu đãi Zalo và email DIMO lưu được trong ngày theo giờ Việt Nam, có nút **Sao chép thông báo**. Nếu hôm nay chưa quét, khối này nhắc quét trước. Nếu đã quét mà không có gì, nội dung là “Hôm nay không có ưu đãi mới.” Zalo chỉ nhận chữ thuần khi dán từ bên ngoài, nên tin dùng biểu tượng (🔔 🏨 💰 📅) và tiêu đề in hoa để nổi bật ở mọi nơi, kể cả điện thoại. Nút sao chép ghi kèm bản có định dạng theo cấu trúc rich text của chính Zalo (mỗi dòng một khối, chữ đậm, nghiêng, màu và cỡ chữ theo bảng của Zalo) để ô soạn tin Zalo có thể giữ màu khi dán; nếu không, bản chữ thuần có biểu tượng được dùng. Giờ quét, nguồn từng ưu đãi và tổng số chỉ hiển thị để đọc, không nằm trong nội dung sao chép.

Lần đầu mở dashboard, sau màn hình Kiểm tra hệ thống, **hướng dẫn làm quen** tự hiện ngay trên giao diện thật. Trang được làm tối, từng khu vực lần lượt được chiếu sáng, có mũi tên và thẻ giải thích. Hướng dẫn gồm 14 bước, đi qua Thao tác (kể cả mục Phân tích AI), Ưu đãi phòng, Tin đã quét, Báo cáo, thanh đầu trang, nhãn thời tiết và bình quota Codex. Người đã xem bản cũ chỉ thấy 3 bước mới (Phân tích AI, Thời tiết và giao diện, Bình quota Codex) ở lần mở tiếp theo. Điều khiển được bằng chuột hoặc bàn phím: ← → chuyển bước, Enter chọn, Tab đi giữa các nút, Esc bỏ qua.

Khi đã hoàn thành hoặc bỏ qua, hướng dẫn không tự hiện lại. Trạng thái lưu trong SQLite của kho, ở khóa `dashboard_tours` của bảng `settings`, nên vẫn giữ sau khi tắt và mở lại dashboard (mỗi lần mở dashboard dùng một cổng mới). Nút **Hướng dẫn** ở đầu trang mở lại phần giới thiệu, kèm hướng dẫn **Sao chép thông báo ưu đãi**.

Nội dung các bước nằm trong `frontend/tours.mjs`. Để thêm bước, gắn `data-tour="tên"` cho phần tử cần chỉ, rồi thêm một mục `{ target, view, title, text }` vào danh sách. Muốn giới thiệu tính năng mới cho người đã xem hướng dẫn, tăng `version` của hướng dẫn và đặt `since` cho các bước mới; khi đó chỉ những bước này hiện lại.

Tại **Thao tác**, **Quét nhóm** đọc danh sách hội thoại và mở hộp chọn nhóm mới. **Quét tin tất cả** đọc lịch sử Zalo Web còn mở được của các nhóm đang theo dõi và đã được duyệt. **Quét tin nhóm đã lưu** tiếp tục từ checkpoint. Các nút cần Collector đang chạy. Tiến độ và lỗi hiển thị trên trang. Khi quyền phân tích nhóm đủ, lượt quét tin có thể chạy Codex CLI cục bộ qua MCP sau khi lưu dữ liệu.

**Trên macOS**, dashboard, Zalo Web và Gmail dùng chung một Chrome DIMO. Vì hồ sơ Chrome đó chỉ mở được một lần, chính dashboard chạy các lượt quét Zalo trên **một tab Zalo duy nhất**. Đó cũng là tab dùng để đăng nhập và để Kiểm tra hệ thống xác minh phiên.
- Các nút quét chạy khi dashboard đang mở, kể cả khi quét nền định kỳ đang tắt. Trạng thái quét hiện **Quét khi bấm nút**.
- Quét nền định kỳ chạy sau khi bật bằng `node src/cli.mjs enable --live`, và cũng chỉ chạy khi dashboard đang mở. Không cần LaunchAgent. Tác vụ nền cũ nếu còn sẽ tự thoát, không mở Chrome thứ hai.
- Tab Zalo mở phía sau để không che dashboard. Đừng mở thêm tab Zalo Web khác trong Chrome DIMO.
- Nếu thoát Chrome DIMO, lượt quét dừng và chờ. DIMO không tự mở lại Chrome; bấm shortcut **Dimo Travel** để mở lại.
- Nếu dashboard bị tắt đột ngột, lần bấm shortcut sau chờ Chrome DIMO cũ đóng hẳn tối đa 20 giây rồi để Chrome mở lại hồ sơ. Nếu vẫn có tiến trình có thể giữ hồ sơ, DIMO báo `BROWSER_PROFILE_IN_USE`. Thoát hẳn Chrome DIMO (Cmd+Q) rồi bấm lại.
- Nếu Chrome DIMO khởi động quá 45 giây, DIMO thử lại một lần với GPU tắt (gặp ở máy Mac ảo không tăng tốc đồ họa). Nếu vẫn không mở được, Kiểm tra hệ thống báo `BROWSER_LAUNCH_TIMEOUT`; trong 3 phút sau đó các bước chạy ngầm báo ngay lỗi này thay vì chờ, còn bấm shortcut thì luôn thử lại.
- Trên Mac chip Apple, shortcut là một script nên macOS có thể mở nó qua Rosetta. Khi đó Chrome cũng chạy bản Intel và mất hàng phút để nạp. Shortcut mới khai báo chạy arm64, còn dashboard luôn được khởi chạy bằng `arch -arm64`, nên Chrome chạy bản gốc kể cả với shortcut cũ. Nên tạo lại shortcut bằng `DIMO_LIVE=1 bash deploy/macos/create-shortcut.sh` sau khi cập nhật.
- Khi shortcut không mở được, hộp báo lỗi không chặn lần bấm tiếp theo. Shortcut tạo trước bản này cần tạo lại bằng `DIMO_LIVE=1 bash deploy/macos/create-shortcut.sh` để có thay đổi đó.

**Quét người** nằm cạnh Quét nhóm. Nút này chỉ đọc danh sách hội thoại để tìm các cuộc trò chuyện 1–1, không mở hay đọc tin nhắn, rồi mở hộp chọn. Tick người cần theo dõi và bấm **Thêm vào theo dõi**.
- DIMO phân biệt người theo ID hội thoại của Zalo. Hai người trùng tên vẫn là hai dòng (hộp chọn ghi thêm 4 số cuối của mã). Người đổi tên vẫn là cùng một dòng và tên được cập nhật ở lần Quét người sau.
- Hội thoại của chính tài khoản (Cloud của tôi) và các dòng nhóm không được đưa vào danh sách.
- Người đã chọn hiện ở **Nhóm & lượt quét**, mục **Liên hệ Zalo 1–1**, có nhãn **Liên hệ** và các nút **Tạm dừng** hoặc **Bỏ theo dõi**. Bỏ theo dõi thì không mở hội thoại đó nữa; tin đã lưu vẫn ở trong kho trên máy.
- Các nút **Quét tin tiếp**, **Quét tin tất cả**, **Quét tin nhóm đã lưu** và **Quét lại nhóm lỗi** đọc cả nhóm lẫn liên hệ đã duyệt, mỗi hội thoại theo mốc riêng. Quét nền định kỳ chỉ đọc nhóm, không mở hội thoại 1–1.
- Liên hệ chưa được chọn không bao giờ bị mở, kể cả với kho mẫu. DIMO chỉ đọc: không gửi tin, không thả cảm xúc. Mở hội thoại có thể khiến người kia thấy "Đã xem".
- Tin từ hội thoại 1–1 đi qua cùng quy trình lọc ưu đãi, bảng giá TA và chính sách. Nguồn của mỗi bản ghi là chính hội thoại đó; MCP ghi `conversation: contact` cho các tin này.
- DIMO chỉ mở liên hệ khi tìm thấy đúng ID trong danh sách hội thoại. Khi đọc, hệ thống đối chiếu dòng đang chọn, tiêu đề và mã tin với hội thoại đã duyệt. Nếu không khớp, hệ thống dừng đọc hội thoại đó. Luồng này đã được kiểm thử bằng dữ liệu mẫu và còn chờ xác minh giao diện chat 1–1 trên Zalo Web thật.

Mở **Xem nhóm gặp lỗi** để dùng **Quét lại nhóm lỗi**. Lượt chạy lại giữ chế độ của lượt trước và bỏ các nhóm đã tạm dừng. Chấp thuận phân tích cho các nhóm đã duyệt theo dõi có thể lưu một lần bằng `node src/cli.mjs privacy approve-tracked-ai --live --confirmed`.

Dùng `node src/cli.mjs groups exclude --live --name "Tên nhóm nội bộ" --confirmed` để loại nhóm khỏi danh sách gợi ý, thao tác quét trên dashboard và lần nhập kết quả quét tuần sau này. Dùng `groups unexclude` với các tùy chọn tương tự để gỡ loại trừ. Nếu nhóm đã được bật quét nền, dùng thêm `groups pause --live --id ID --confirmed`.

**Quét tin tiếp** lưu tin từ giây liền sau thời điểm quét gần nhất của từng nhóm. Ví dụ, nhóm quét lúc `10:00:00` chỉ lưu thêm tin từ `10:00:01` trong lượt này.

Tệp đối tác gửi qua Zalo (PDF, Excel, Word, PowerPoint, CSV) được tải bản gốc vào kho. Khi phân tích, Codex đọc nội dung tệp bằng công cụ MCP `read_attachment_document` và trích dẫn nguyên văn làm bằng chứng. PDF được đọc bằng gói `pdfjs-dist`; các loại tệp khác đọc bằng thư viện có sẵn của Node. Mỗi lô phân tích chỉ gồm tin của một nhóm, và backend chạy Codex thành nhiều phiên ngắn, mỗi phiên tối đa 5 lô.

Khi phân tích qua MCP, Codex gọi `get_processing_reference` theo nhóm để tra kinh nghiệm tham khảo, bảng giá hợp tác và chính sách phòng. Quy trình và cách phân loại nằm trong [hướng dẫn phân tích](prompts/DAILY_EXTRACTION.md).

Có thể chọn model phân tích Codex hoặc Gemini trong dashboard. Trên macOS, Gemini đang tạm khóa: bước Kiểm tra Gemini hiện **Tạm khóa**, model Gemini không chọn được (`GEMINI_LOCKED_ON_MACOS`), còn lựa chọn Gemini đã lưu từ trước sẽ chạy bằng Codex. Gemini (lệnh `agy`) chạy qua Agent Client Protocol (`agy acp`), không qua chế độ `-p`. Với mỗi phiên:

- DIMO tạo một thư mục làm việc tạm rỗng và gắn MCP `dimo-zalo` cho riêng phiên đó, không sửa cấu hình MCP chung của `agy`. Dữ liệu `agy` ghi cho phiên (hội thoại, transcript, ảnh và kết quả dài) nằm trong thư mục riêng `~/.gemini/dimo-acp-<mã>`. DIMO xóa thư mục này khi phiên kết thúc, và dọn thư mục sót của phiên bị ngắt sau 6 giờ.
- DIMO chọn model trong phiên, ví dụ `gemini-4-neon-medium`, và gửi kèm toàn văn hướng dẫn phân tích, nên model không cần đọc tệp trong dự án.
- DIMO tự trả lời mọi yêu cầu cấp quyền: chỉ cho phép một lần với công cụ của `dimo-zalo`. DIMO không chọn "luôn cho phép" nên không ghi quy tắc vào cài đặt `agy`.
- `agy` lưu kết quả công cụ dài hơn khoảng 10 KB thành tệp trong thư mục của phiên, model chỉ thấy bản bị cắt đoạn giữa. Vì vậy model được mở đúng các tệp trong thư mục đó để đọc đủ tài liệu. Lệnh đọc tệp của `agy` không hỏi quyền, nên DIMO tự theo dõi: đọc tệp ngoài thư mục phiên, lệnh shell, ghi tệp, trình duyệt, web hay công cụ của plugin khác đều làm DIMO hủy lượt ngay.
- Gemini không xem ảnh gốc. Tin có ảnh vẫn do Gemini xử lý khi chữ trong tin và OCR đã đủ. Khi phải nhìn ảnh gốc mới xác định được giá, hạng phòng, khoảng ngày đóng bán hay điều kiện, kể cả khi OCR báo hoàn tất nhưng thiếu số liệu, Gemini báo `needs_image`. Tin đó chuyển sang trạng thái **Chờ model đọc ảnh** (`awaiting_image`, bảng `image_requests`, gắn với đúng phiên bản tin). MCP từ chối `get_attachment_image` và trích dẫn ngoài OCR với engine không xem được ảnh (`IMAGE_REQUIRES_VISION_ENGINE`). Các tin khác trong lô vẫn hoàn tất bình thường. Khi chỉ còn tin cần đọc ảnh, vòng phân tích dừng với lý do `image_required` và không gọi Gemini thêm.
- Lượt kết thúc khi `agy` trả `stopReason`. DIMO đóng phiên, đóng tiến trình và xóa các thư mục tạm. Quá 15 phút thì DIMO hủy lượt rồi dừng tiến trình (Codex: 10 phút).
- Lô do Gemini xử lý mang nhãn `extractor = gemini`, do bộ chạy đặt; giá trị model tự truyền bị bỏ qua. Khóa `analysis_last_session` trong bảng `settings` lưu tóm tắt phiên gần nhất: lý do dừng, số token, số lần gọi công cụ, số tệp đã mở và tên công cụ bị chặn. Tóm tắt không chứa nội dung tin.

`node tests/agy-smoke.mjs` chạy thử Gemini qua ACP và MCP trên kho tổng hợp (mặc định `gemini-4-neon-medium`). Lệnh này dùng quota model.

Ở **Thao tác**, mục **Phân tích AI** cho biết số tin chờ phân tích và phần trăm **còn lại** của quota Codex 5 giờ và 1 tuần, kèm giờ đặt lại. DIMO đọc quota qua Codex App Server (`account/rateLimits/read`), không gọi model nên không tốn quota. Khi một loại quota đã hết, DIMO không khởi động Codex; nếu quota hết giữa lượt, lượt quét báo "phân tích bị gián đoạn" thay vì "đã xong". Tin còn lại vẫn chờ, lô dang dở được lượt sau chạy tiếp. Nút **Tiếp tục phân tích** phân tích tiếp mà không quét lại Zalo và tự bật khi quota mở lại. Sau mỗi lượt, DIMO ghi lại mức quota đã dùng để ước tính số tin còn xử lý được; việc dùng Codex ở nơi khác trên cùng tài khoản cũng làm thay đổi số này. Đăng nhập Codex bằng khóa API không có quota 5 giờ hay 1 tuần nên không bị chặn.

**Bình quota** ở góc phải dưới có trên mọi trang. Mực nước bằng loại quota còn ít hơn; khuôn mặt cười khi còn nhiều, mếu khi còn ít và ngủ khi hết. Bấm vào để xem từng loại quota, giờ mở lại và ước tính. Khi tab đang mở trên màn hình, bình đọc lại quota khoảng mỗi phút.

**Nền thời tiết.** Nền trang đổi theo thời tiết thực tế ở phường Trường Vinh (Vinh, Nghệ An) từ Open-Meteo, cập nhật 15 phút một lần, và theo buổi: ngày từ 6:00, đêm từ 18:00 giờ Việt Nam. Có 5 kiểu (trời quang, mây, mưa, dông, sương mù), mỗi kiểu có màu ngày và đêm riêng. Chỉ nền ngoài, thanh đầu trang và thanh bên đổi màu; bảng và khung dữ liệu luôn giữ nền sáng, chữ đạt độ tương phản WCAG AA ở mọi kiểu. Bấm nhãn thời tiết trên thanh đầu trang để xem dự báo vài giờ tới, tắt **Hiệu ứng động** hoặc tắt **Nền đổi theo thời tiết**. Chỉ tọa độ của phường được gửi ra ngoài. Khi không lấy được thời tiết, ban ngày giữ giao diện thường, ban đêm vẫn chuyển sang nền đêm.

Khi đang quét Zalo, quét Gmail hoặc AI đang phân tích, một thẻ hoạt hình cho biết tiến độ. Lần mở shortcut sau mỗi bản cập nhật tự thay dashboard đang chạy bản cũ, trừ khi nó đang quét hoặc phân tích.

Ở **Thao tác**, mục **Tin chờ đọc ảnh gốc** báo số tin chờ và lý do, ví dụ “Có 3 tin cần đọc ảnh gốc. Đổi sang Codex để xử lý tiếp.” Nút **Tiếp tục bằng Codex** chỉ chạy sau khi bấm và xác nhận, chỉ lấy các tin đang chờ đọc ảnh, và không đổi model mặc định. Codex dùng model Codex đã chọn, nếu không có thì dùng model mặc định từ lần quét model gần nhất. Trước khi chạy, DIMO kiểm tra Codex như bước Kiểm tra Codex. Nếu Codex chưa cài, chưa đăng nhập hoặc chưa có model, hàng chờ giữ nguyên và trang chỉ sang **Kiểm tra hệ thống**. Sau lượt chạy, trang báo số tin đã xử lý và số còn chờ. Ảnh Codex vẫn không đọc rõ chuyển sang cần người duyệt; đề xuất chỉ dựa trên phần Codex đọc từ ảnh (OCR không xác minh được) cũng chờ người xác nhận như trước. Bấm hai lần, tải lại trang hay khởi động lại dashboard đều nhập vào cùng một lượt; lượt bị ngắt được báo là dừng giữa chừng và chạy tiếp từ lô Codex đang mở.

DIMO tìm Codex CLI theo thứ tự: đường dẫn đã lưu, `PATH`, gói npm, rồi bản đi kèm ứng dụng Codex desktop (Windows: gói Store, tra tên gói trong registry của người dùng; macOS: Homebrew và `Codex.app`, vì ứng dụng mở từ Finder hoặc LaunchAgent không có `PATH` của Terminal).

`node src/cli.mjs analyze --live` chạy cùng bước phân tích mà lượt quét gọi sau khi lưu tin, với model đã chọn. `node tests/vision-acceptance.mjs` dựng kho tổng hợp cho luồng Gemini → Tiếp tục bằng Codex trên Windows và luồng chỉ Codex trên Windows hoặc macOS.

`node tests/vision-flow.mjs` tự chạy trọn luồng đó trên dữ liệu tổng hợp:
- mở shortcut và Kiểm tra hệ thống;
- chọn model, chạy phân tích;
- bấm Tiếp tục bằng Codex, kể cả bấm đúp và tải lại trang;
- dừng đột ngột dashboard rồi chạy tiếp;
- kiểm tra kho và dọn sạch.

Lệnh này dùng quota model thật. `DIMO_FLOW_ENGINE=gemini` là mặc định trên Windows: Gemini phân tích, rồi Codex đọc ảnh. `DIMO_FLOW_ENGINE=codex` chỉ dùng Codex, và là chế độ duy nhất chạy được trên macOS.

Mở [workflow nghiệm thu macOS](https://github.com/EXHung/zl-dimo/actions/workflows/macos-acceptance.yml) và bấm **Run workflow**. Workflow chạy trên runner macOS của GitHub:
- bộ test Chrome, có kiểm tra khóa Gemini;
- `codex-smoke`;
- `vision-flow` chế độ Codex, gồm phân tích chạy từ một LaunchAgent tạm và đối chiếu giá Codex đọc được với giá chỉ có trong ảnh mẫu.

Phần có AI cần secret `OPENAI_API_KEY` trong [Actions secrets](https://github.com/EXHung/zl-dimo/settings/secrets/actions). Trên runner, Codex CLI đăng nhập bằng khóa API này; trên máy người dùng, Codex CLI dùng phiên đăng nhập sẵn có. Workflow không cài agy.

### Kết nối Google Drive cho ảnh hạng phòng

Trong kho thật, mở **Thao tác → Google Drive** và bấm **Kết nối Google Drive**. Phiên này dùng chung cho tất cả khách sạn trong kho. Với mỗi khách sạn, chỉ cần lưu link album mà tài khoản Google đã chọn có quyền xem. Lần đầu, dùng cấu hình **Desktop app** từ dự án Google Cloud đã bật Drive API. Nếu ứng dụng OAuth đang ở chế độ Testing, tài khoản Google cần có trong danh sách người dùng thử.

Chọn tài khoản có quyền xem album trong trình duyệt, đồng ý cấp quyền đọc, rồi quay lại dashboard. Dashboard báo kết nối thành công sau khi xác minh với Drive API. Có thể dùng **Kết nối lại Google Drive** để đổi tài khoản và **Đổi cấu hình OAuth** để thay Client ID hoặc Client secret.

## Cài đặt và vận hành

- [Windows và macOS](docs/CROSS_PLATFORM.md)
- [Collector, Zalo Web và PoC](docs/BROWSER_COLLECTOR.md)
- [Chạy nền, tự khởi động và dừng](docs/BACKGROUND_SERVICE.md)
- [MCP, phân tích và báo cáo](docs/DAILY_WORKFLOW.md)
- [Dot và lịch chạy](docs/DOT_INTEGRATION.md)
- [Backup và khôi phục](docs/BACKUP_RESTORE.md)
- [Xử lý sự cố](docs/TROUBLESHOOTING.md)

`node src/cli.mjs help` liệt kê các lệnh. Các lệnh mặc định dùng kho synthetic. `--live` chọn kho riêng. Hồ sơ nguồn, dữ liệu, ảnh, báo cáo và backup nằm ngoài Git.
