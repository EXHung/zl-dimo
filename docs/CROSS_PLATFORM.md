# Cài đặt trên Windows và macOS

Yêu cầu Node.js 24.14+ thuộc dòng 24.x và npm. Chrome bản desktop cần cho adapter web. Dùng client Codex hiện tại để đăng ký MCP. Kho mặc định là `mock`, dưới thư mục dữ liệu ứng dụng của người dùng. Kho `live` có thư mục riêng. Cả hai hệ điều hành dùng chung lockfile và source.

| Nền tảng | Dữ liệu mặc định | Khởi động khi đăng nhập | Mức kiểm chứng |
| --- | --- | --- | --- |
| Windows x64 | `%LOCALAPPDATA%\DIMO Zalo Intelligence\mock` hoặc `live` | Task Scheduler trong phiên người dùng | Windows hiện tại chạy bộ test, Chrome và Codex MCP synthetic. |
| macOS Apple Silicon / Intel | `~/Library/Application Support/DIMO Zalo Intelligence/mock` hoặc `live` | LaunchAgent | Kiểm tra cú pháp Bash. Cần thiết bị macOS để thử build/runtime. |
| Windows ARM64 | Kiến trúc thư mục tương tự | Task Scheduler | Chưa kiểm chứng. |

## Windows

Mở PowerShell, tải mã nguồn và chuyển vào thư mục dự án.

```powershell
git clone https://github.com/EXHung/zl-dimo.git
cd zl-dimo
```

```powershell
./deploy/windows/install.ps1
./deploy/windows/install.ps1 -RegisterMcp
./deploy/windows/install.ps1 -InstallTask
./deploy/windows/start.ps1
```

Các dòng trên có thể chọn theo nhu cầu. Thao tác cùng lúc có thể gộp `-RegisterMcp -InstallTask` vào một lệnh cài. Windows Task Scheduler cần Windows Script Host để giữ tiến trình Node ẩn. Đối với live, đăng nhập và chọn nhóm bằng CLI trước, rồi dùng `-Live` khi cài và quản lý.

Sau khi [thiết lập tài khoản và nhóm](../README.md#thiết-lập-lần-đầu), cài và bật dịch vụ live bằng `./deploy/windows/install.ps1 -Live -InstallTask` và `./deploy/windows/start.ps1 -Live`.

## macOS

Mở Terminal, tải mã nguồn và chuyển vào thư mục dự án.

```sh
git clone https://github.com/EXHung/zl-dimo.git
cd zl-dimo
```

```sh
bash deploy/macos/install.sh
DIMO_REGISTER_MCP=1 DIMO_INSTALL_AGENT=1 bash deploy/macos/install.sh
bash deploy/macos/start.sh
```

Đối với live, đăng nhập và chọn nhóm bằng CLI trước, rồi đặt `DIMO_LIVE=1` khi cài và quản lý. Đặt `DIMO_DATA_DIR` nếu dùng thư mục khác. Chạy với tài khoản người dùng thường. Chrome và các dependency khác lấy từ kênh chính thức.

Sau khi [thiết lập tài khoản và nhóm](../README.md#thiết-lập-lần-đầu), cài và bật dịch vụ live bằng `DIMO_LIVE=1 DIMO_INSTALL_AGENT=1 bash deploy/macos/install.sh` và `DIMO_LIVE=1 bash deploy/macos/start.sh`.

Installer chỉ đăng ký MCP và tự khởi động khi người dùng chọn tùy chọn đó. Khi đăng ký MCP, installer sao lưu `config.toml` trước khi thêm server và báo nếu tên `dimo-zalo` đã được sử dụng. Mở lại Codex sau khi cài. Gỡ background task giữ dữ liệu và cấu hình MCP. Có thể dùng `codex mcp remove dimo-zalo` riêng khi chủ máy muốn bỏ entry.
