# Cài đặt trên Windows và macOS

Cài sẵn Git, Node.js 24.14 trở lên thuộc dòng 24.x (kèm npm) và Google Chrome. Mỗi bộ cài tạo lối tắt **Dimo Travel** trên Desktop. Sau khi cài, giữ thư mục `zl-dimo` ở nguyên vị trí vì lối tắt trỏ vào thư mục này.

| Nền tảng | Dữ liệu mặc định | Khởi động khi đăng nhập | Mức kiểm chứng |
| --- | --- | --- | --- |
| Windows x64 | `%LOCALAPPDATA%\DIMO Zalo Intelligence\mock` hoặc `live` | Task Scheduler trong phiên người dùng | Windows hiện tại chạy bộ test, Chrome và Codex MCP synthetic. |
| macOS Apple Silicon / Intel | `~/Library/Application Support/DIMO Zalo Intelligence/mock` hoặc `live` | LaunchAgent | Apple Silicon đã chạy bộ test Chrome và luồng Codex qua shortcut trên [GitHub Actions](https://github.com/EXHung/zl-dimo/actions/runs/46171482173). Intel chưa kiểm chứng. |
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

Mở Terminal và chạy lần lượt ba dòng sau.

```sh
git clone https://github.com/EXHung/zl-dimo.git
cd zl-dimo
bash deploy/macos/install.sh
```

Cài xong, bấm đúp **Dimo Travel** trên Desktop để mở dashboard ở chế độ chạy thử.

Để dùng Zalo và Gmail thật, làm theo [phần đăng nhập và chọn nhóm](../README.md#thiết-lập-lần-đầu), rồi chạy hai lệnh dưới đây trong thư mục `zl-dimo`. Lệnh cài cập nhật lối tắt **Dimo Travel** để mở kho thật. Lệnh thứ hai bật quét Zalo nền qua LaunchAgent.

```sh
DIMO_LIVE=1 DIMO_INSTALL_AGENT=1 bash deploy/macos/install.sh
DIMO_LIVE=1 bash deploy/macos/start.sh
```

## Dành cho agent cài macOS

Khi người dùng giao việc cài đặt, hãy thực hiện các bước dưới đây trên máy Mac của họ để bàn giao một shortcut đã kiểm tra.

1. Dùng `uname -s` để xác nhận máy chạy lệnh trả về `Darwin`. Cài dưới tài khoản sẽ dùng DIMO và có phiên Desktop đang mở. Nếu đang ở runner hoặc máy khác, hãy báo rõ để người dùng biết cài đặt trên máy đích còn chờ.
2. Kiểm tra Git, Node.js 24.14 trở lên thuộc dòng 24.x, npm và Google Chrome. Cài các phụ thuộc còn thiếu từ nguồn chính thức trong quyền hiện có. Với Codex, ưu tiên CLI hoặc bản đi kèm ứng dụng Codex đã có trên máy. Nếu thiếu, cài `@openai/codex` bằng npm khi tài khoản có quyền ghi. Dùng phiên Codex của người dùng hoặc để họ tự đăng nhập nếu cần. Gemini đang tạm khóa trên macOS.
3. Clone repo vào thư mục sẽ giữ lâu dài, hoặc dùng bản clone đúng repo đã có. Dùng lệnh [cài macOS ở trên](#macos) để thiết lập kho thử nghiệm và tạo `~/Desktop/Dimo Travel.app`. Khi cài mới, bỏ các biến `DIMO_LIVE`, `DIMO_DATA_DIR`, `DIMO_SHORTCUT_DIR`, `DIMO_SKIP_SHORTCUT`, `DIMO_INSTALL_AGENT` và `DIMO_REGISTER_MCP` khỏi môi trường của lệnh để dùng đúng mặc định. Nếu đã có shortcut dùng kho thật hoặc trỏ sang bản cài khác, giữ shortcut và kho hiện có rồi xác định đúng bản cài trước khi thay đổi. Người dùng tự đăng nhập Zalo và Gmail khi chuyển sang dùng dữ liệu thật.
4. Từ thư mục repo, xác nhận `node src/cli.mjs doctor` báo `integrity: "ok"` và chạy `DIMO_TEST_BROWSER=1 npm test`. Kiểm tra shortcut có tệp chạy và thông tin ứng dụng hợp lệ:

   ```sh
   test -x "$HOME/Desktop/Dimo Travel.app/Contents/MacOS/dimo-travel" &&
     plutil -lint "$HOME/Desktop/Dimo Travel.app/Contents/Info.plist" &&
     open "$HOME/Desktop/Dimo Travel.app"
   ```

   Xác nhận Chrome mở dashboard DIMO từ chính shortcut và màn **Kiểm tra hệ thống** tải được. Kiểm tra **Codex** báo sẵn sàng nếu đã đăng nhập, và **Gemini** hiện **Tạm khóa**. Việc cài thử chỉ cần kho mẫu, nên không cần đăng nhập Zalo hoặc Gmail để vượt qua bước này.
5. Khi bộ test đạt và dashboard mở được, báo người dùng **“Đã cài và kiểm tra Dimo Travel. Bạn ra Desktop và bấm đúp Dimo Travel để mở.”** Kèm kết quả test và tình trạng Codex. Nếu còn lỗi hoặc cần đăng nhập, báo bước đã đạt và phần đang chờ. Giữ thư mục cài ở nguyên vị trí để shortcut tiếp tục hoạt động.

## Cập nhật DIMO trên macOS

Khi cập nhật máy Mac đã cài DIMO, dùng tài khoản đang sử dụng ứng dụng và làm theo các bước sau.

1. Xác nhận `uname -s` trả về `Darwin`. Kiểm tra `~/Desktop/Dimo Travel.app/Contents/MacOS/dimo-travel` để tìm đúng thư mục repo mà shortcut đang mở. Ghi nhận tùy chọn `--live` và `--data-dir` nếu có. Giữ nguyên shortcut, chế độ kho, thư mục dữ liệu và các phiên đăng nhập hiện có.
2. Trong đúng thư mục repo, kiểm tra `git remote -v`, `git status --short` và nhánh đang dùng. Với bản cài theo `main` và cây làm việc sạch, chạy các lệnh sau. Nếu có sửa đổi cục bộ, nhánh riêng hoặc xung đột, báo rõ để bảo toàn thay đổi.

   ```sh
   git pull --ff-only origin main
   npm ci --ignore-scripts --no-fund
   DIMO_TEST_BROWSER=1 npm test
   ```

3. Chờ các lượt đang chạy kết thúc rồi mở lại shortcut bằng `open "$HOME/Desktop/Dimo Travel.app"`. Nếu dashboard cũ vẫn chạy, dừng đúng tiến trình dashboard của bản cài khi đã rảnh rồi mở lại shortcut. Giữ nguyên tác vụ quét nền.
4. Mở **Kiểm tra hệ thống**. Với kho mẫu, ba bước **Kết nối Chrome**, **Đăng nhập Zalo** và **Đăng nhập Gmail** phải ghi **Chế độ mẫu**. Bấm **Mở sổ giá mẫu** để xác nhận dashboard mở được. Với kho thật, xem kết quả xác minh thực tế của Zalo và Gmail. Báo rõ mục cần người dùng đăng nhập hoặc bật quét nền nếu có. Chỉ kiểm tra trạng thái kết nối trong lượt cập nhật.
5. Báo commit đã cài, kết quả test và tình trạng kiểm tra hệ thống. Khi shortcut đã mở được bản mới, báo người dùng có thể ra Desktop và bấm đúp **Dimo Travel**.

## Tùy chọn nâng cao

Để đăng ký MCP vào Codex, có thể thêm `-RegisterMcp` vào lệnh cài trên Windows hoặc đặt biến `DIMO_REGISTER_MCP=1` trước lệnh `bash deploy/macos/install.sh`.

Installer chỉ đăng ký MCP và tự khởi động khi người dùng chọn tùy chọn đó. Khi đăng ký MCP, installer sao lưu `config.toml` trước khi thêm server và báo nếu tên `dimo-zalo` đã được sử dụng. Mở lại Codex sau khi cài. Gỡ background task giữ dữ liệu và cấu hình MCP. Có thể dùng `codex mcp remove dimo-zalo` riêng khi chủ máy muốn bỏ entry.
