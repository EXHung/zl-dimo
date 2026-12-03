# Cài đặt trên Windows và macOS

Cài sẵn Git, Node.js 24.14 trở lên thuộc dòng 24.x (kèm npm) và Google Chrome. Mỗi bộ cài tạo lối tắt **Dimo Travel** trên Desktop. Sau khi cài, giữ thư mục `zl-dimo` ở nguyên vị trí vì lối tắt trỏ vào thư mục này.

| Nền tảng | Dữ liệu mặc định | Khởi động khi đăng nhập | Mức kiểm chứng |
| --- | --- | --- | --- |
| Windows x64 | `%LOCALAPPDATA%\DIMO Zalo Intelligence\mock` hoặc `live` | Task Scheduler trong phiên người dùng | Windows hiện tại chạy bộ test, Chrome và Codex MCP synthetic. |
| macOS Apple Silicon / Intel | `~/Library/Application Support/DIMO Zalo Intelligence/mock` hoặc `live` | Dashboard, trên tab Zalo của Chrome DIMO dùng chung | Apple Silicon đã chạy bộ test Chrome và luồng Codex qua shortcut trên [GitHub Actions](https://github.com/EXHung/zl-dimo/actions/runs/46171482173). Intel chưa kiểm chứng. |
| Windows ARM64 | Kiến trúc thư mục tương tự | Task Scheduler | Chưa kiểm chứng. |

## Windows

Mở PowerShell và chạy lần lượt ba dòng sau.

```powershell
git clone https://github.com/EXHung/zl-dimo.git
cd zl-dimo
./deploy/windows/install.ps1
```

Cài xong, bấm đúp **Dimo Travel** trên Desktop để mở dashboard ở chế độ chạy thử.

Để dùng Zalo và Gmail thật, làm theo [phần đăng nhập và chọn nhóm](../README.md#thiết-lập-lần-đầu), rồi chạy hai lệnh dưới đây trong thư mục `zl-dimo`. Lệnh cài cập nhật lối tắt **Dimo Travel** để mở kho thật. Lệnh thứ hai bật quét Zalo nền qua Task Scheduler.

```powershell
./deploy/windows/install.ps1 -Live -InstallTask
./deploy/windows/start.ps1 -Live
```

## macOS

Với máy dùng DIMO hằng ngày, tạo shortcut **Dimo Travel** mở kho thật. Mở Terminal, tải repo nếu máy chưa có, rồi làm theo quy trình ngay bên dưới.

```sh
git clone https://github.com/EXHung/zl-dimo.git
cd zl-dimo
```

Bản dùng để bàn giao luôn mở kho thật. Kho mẫu dùng cho thử nghiệm và có thể cài riêng bằng `bash deploy/macos/install.sh` khi cần.

## Dành cho agent cài macOS

Khi người dùng giao việc cài đặt, hãy chuẩn bị kho thật và bàn giao shortcut đã kiểm tra trên máy Mac của họ.

1. Dùng `uname -s` để xác nhận máy chạy lệnh trả về `Darwin`. Cài dưới tài khoản sẽ dùng DIMO và có phiên Desktop đang mở. Nếu đang ở runner hoặc máy khác, hãy báo rõ để người dùng biết cài đặt trên máy đích còn chờ.
2. Kiểm tra Git, Node.js 24.14 trở lên thuộc dòng 24.x, npm và Google Chrome. Cài các phụ thuộc còn thiếu từ nguồn chính thức trong quyền hiện có. Với Codex, ưu tiên CLI hoặc bản đi kèm ứng dụng Codex đã có trên máy. Nếu thiếu, cài `@openai/codex` bằng npm khi tài khoản có quyền ghi. Dùng phiên Codex của người dùng hoặc để họ tự đăng nhập nếu cần. Gemini đang tạm khóa trên macOS.
3. Clone repo vào thư mục sẽ giữ lâu dài, hoặc dùng đúng bản clone hiện có. Nếu có shortcut live, giữ nguyên thư mục dữ liệu của nó. Nếu mới cài hoặc shortcut đang mở kho mẫu, chuẩn bị kho thật và tạo shortcut live ngay cả khi người dùng chưa đăng nhập. Với kho thật mặc định, chạy:

   ```sh
   npm ci --ignore-scripts --no-fund
   node src/cli.mjs doctor --live
   DIMO_LIVE=1 bash deploy/macos/create-shortcut.sh
   ```

   Nếu đã có kho thật ở đường dẫn tùy chỉnh, dùng `--data-dir` với CLI và `DIMO_DATA_DIR` với script. Dùng thư mục live riêng khi chuyển từ kho mẫu. Giữ dữ liệu và hồ sơ trình duyệt cũ tại chỗ.
4. Mở **Kiểm tra hệ thống** trong dashboard live. Nếu cần thiết lập Zalo lần đầu và nút đăng nhập chưa xuất hiện, chạy `node src/cli.mjs login --live --confirmed` để mở tab Zalo DIMO và để người dùng tự quét QR. Hỏi địa chỉ Gmail công việc nếu chưa cấu hình, lưu bằng `node src/cli.mjs mail account --live --account ĐỊA_CHỈ_EMAIL --confirmed` và để người dùng tự đăng nhập qua **Mở Gmail DIMO** hoặc `node src/cli.mjs mail open --live`. Sau khi đăng nhập, quay về tab dashboard để kiểm tra lại.
5. Nếu kho mới chưa có tài khoản và cấu hình Zalo, chờ các lượt đang chạy kết thúc, dừng dashboard và đóng Chrome DIMO. Chạy `node src/cli.mjs groups enroll --live --name "TÊN NHÓM ĐÃ DUYỆT" --confirmed --approve-read` để thiết lập nhóm đầu tiên sau khi người dùng đồng ý. Mở lại shortcut sau khi lệnh kết thúc. Từ đây, dùng **Quét nhóm** và **Quét người** để thêm mục theo dõi trong dashboard. Nếu người dùng muốn quét nền định kỳ, chạy `node src/cli.mjs enable --live`. Các lượt định kỳ chạy trong dashboard, nên không cần LaunchAgent.
6. Xác nhận `doctor --live` báo `integrity: "ok"` và chạy `DIMO_TEST_BROWSER=1 npm test`. Kiểm tra shortcut có tệp chạy và thông tin ứng dụng hợp lệ:

   ```sh
   test -x "$HOME/Desktop/Dimo Travel.app/Contents/MacOS/dimo-travel" &&
     plutil -lint "$HOME/Desktop/Dimo Travel.app/Contents/Info.plist" &&
     open "$HOME/Desktop/Dimo Travel.app"
   ```

   Xác nhận shortcut truyền `--live`, Chrome mở đúng dashboard, và màn **Kiểm tra hệ thống** báo trạng thái Zalo và Gmail của kho thật. Kiểm tra **Codex** báo sẵn sàng nếu đã đăng nhập, và **Gemini** hiện **Tạm khóa**.
7. Khi bộ test đạt và shortcut live mở được, báo người dùng ra Desktop bấm đúp **Dimo Travel**. Kèm kết quả test và từng mục còn chờ như đăng nhập, duyệt nhóm hoặc bật quét nền. Giữ thư mục cài ở nguyên vị trí để shortcut tiếp tục hoạt động.

## Cập nhật DIMO trên macOS

Khi cập nhật máy Mac đã cài DIMO, dùng tài khoản đang sử dụng ứng dụng và làm theo các bước sau.

1. Xác nhận `uname -s` trả về `Darwin`. Kiểm tra `~/Desktop/Dimo Travel.app/Contents/MacOS/dimo-travel` để tìm đúng thư mục repo mà shortcut đang mở. Ghi nhận `--live` và `--data-dir` nếu có. Giữ kho thật và các phiên đăng nhập hiện có.
2. Trong đúng thư mục repo, kiểm tra `git remote -v`, `git status --short` và nhánh đang dùng. Với bản cài theo `main` và cây làm việc sạch, chạy các lệnh sau. Nếu có sửa đổi cục bộ, nhánh riêng hoặc xung đột, báo rõ để bảo toàn thay đổi.

   ```sh
   git pull --ff-only origin main
   npm ci --ignore-scripts --no-fund
   DIMO_TEST_BROWSER=1 npm test
   ```

3. Nếu shortcut cũ đang mở kho mẫu, thực hiện các bước chuẩn bị kho thật và tạo shortcut live trong [quy trình cài ở trên](#dành-cho-agent-cài-macos). Với shortcut live, giữ nguyên cấu hình. Chờ các lượt đang chạy kết thúc rồi mở lại shortcut bằng `open "$HOME/Desktop/Dimo Travel.app"`. Nếu dashboard cũ vẫn chạy, dừng đúng tiến trình dashboard khi đã rảnh rồi mở lại shortcut. Quét Zalo chạy trong dashboard. LaunchAgent cũ nếu còn sẽ tự thoát, không cần gỡ.
4. Xác nhận shortcut truyền `--live`, rồi mở **Kiểm tra hệ thống** để xem trạng thái Zalo và Gmail của kho thật. Nếu cần đăng nhập lần đầu, mở đúng trình duyệt DIMO để người dùng tự đăng nhập theo quy trình cài. Báo rõ mục nào đang chờ. Chỉ kiểm tra trạng thái kết nối trong lượt cập nhật.
5. Báo commit đã cài, kết quả test và tình trạng kiểm tra hệ thống. Khi shortcut đã mở được bản mới, báo người dùng có thể ra Desktop và bấm đúp **Dimo Travel**.

## Tùy chọn nâng cao

Để đăng ký MCP vào Codex, có thể thêm `-RegisterMcp` vào lệnh cài trên Windows hoặc đặt biến `DIMO_REGISTER_MCP=1` trước lệnh `bash deploy/macos/install.sh`.

Installer chỉ đăng ký MCP và tự khởi động khi người dùng chọn tùy chọn đó. Khi đăng ký MCP, installer sao lưu `config.toml` trước khi thêm server và báo nếu tên `dimo-zalo` đã được sử dụng. Mở lại Codex sau khi cài. Gỡ background task giữ dữ liệu và cấu hình MCP. Có thể dùng `codex mcp remove dimo-zalo` riêng khi chủ máy muốn bỏ entry.
