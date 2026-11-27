# Cài đặt trên Windows và macOS

Cài sẵn Git, Node.js 24.14 trở lên thuộc dòng 24.x (kèm npm) và Google Chrome. Mỗi bộ cài tạo lối tắt **Dimo Travel** trên Desktop. Sau khi cài, giữ thư mục `zl-dimo` ở nguyên vị trí vì lối tắt trỏ vào thư mục này.

| Nền tảng | Dữ liệu mặc định | Khởi động khi đăng nhập | Mức kiểm chứng |
| --- | --- | --- | --- |
| Windows x64 | `%LOCALAPPDATA%\DIMO Zalo Intelligence\mock` hoặc `live` | Task Scheduler trong phiên người dùng | Windows hiện tại chạy bộ test, Chrome và Codex MCP synthetic. |
| macOS Apple Silicon / Intel | `~/Library/Application Support/DIMO Zalo Intelligence/mock` hoặc `live` | LaunchAgent | Kiểm tra cú pháp Bash. Cần thiết bị macOS để thử build/runtime. |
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

## Tùy chọn nâng cao

Để đăng ký MCP vào Codex, có thể thêm `-RegisterMcp` vào lệnh cài trên Windows hoặc đặt biến `DIMO_REGISTER_MCP=1` trước lệnh `bash deploy/macos/install.sh`.

Installer chỉ đăng ký MCP và tự khởi động khi người dùng chọn tùy chọn đó. Khi đăng ký MCP, installer sao lưu `config.toml` trước khi thêm server và báo nếu tên `dimo-zalo` đã được sử dụng. Mở lại Codex sau khi cài. Gỡ background task giữ dữ liệu và cấu hình MCP. Có thể dùng `codex mcp remove dimo-zalo` riêng khi chủ máy muốn bỏ entry.
