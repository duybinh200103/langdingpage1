# Xe Ghép Thái Bình

Web đặt xe ghép, đón tận nhà, trả tận nơi. Chạy trên mọi điện thoại qua trình duyệt, không cần cài app.

| Trang | Địa chỉ | Dành cho |
|---|---|---|
| Đặt xe | `/` | Khách: tự lấy vị trí đón, nhập SĐT, địa chỉ, chọn điểm đến, xem giá, đặt và theo dõi xe |
| Bác tài | `/taixe` | Đăng ký, bật trực tuyến, nhận chuyến trong bán kính 20 km, cập nhật trạng thái, xem phí cần nộp |
| Quản trị | `/quantri` | Chủ app: duyệt/khóa bác tài, xem chuyến, thu phí, chỉnh giá cước |

## Cách hoạt động

1. Khách mở web, trình duyệt lấy vị trí GPS làm điểm đón (kéo ghim để chỉnh), nhập SĐT, địa chỉ, chọn điểm đến.
2. Máy chủ tìm các bác tài **đang trực tuyến, đã được duyệt, trong bán kính 20 km** và còn đủ ghế trống. Chỉ những xe đó thấy chuyến và được báo rung, chuông.
3. Bác tài nào bấm **Nhận chuyến** trước sẽ được chuyến. Khách thấy tên, SĐT, biển số và vị trí xe theo thời gian thực.
4. Giá:
   - **Đi ghép:** giá mỗi ghế = số km × 1.700 đ (tối thiểu 50.000 đ/ghế), nhân số ghế.
   - **Bao xe:** giá = số km × 8.000 đ (tối thiểu 150.000 đ).
   - Số km = đường chim bay × 1,25 (ước lượng đường đi).
5. Mỗi ghế trích **10%** phí ứng dụng (bao xe: 10% giá chuyến). Khi bác tài bấm Hoàn thành, phí được cộng vào số tiền bác tài phải nộp. Quản trị bấm "Đã thu" khi nhận tiền. Nợ tới hạn mức (mặc định 500.000 đ) thì bác tài không nhận được chuyến mới cho tới khi nộp.

Mọi con số trên đổi được trong **Quản trị → Cài đặt**.

## Chạy thử trên máy

Cần **Node.js 22.5 trở lên** (không cần cài thêm thư viện nào).

```bash
cd xeghep
ADMIN_PASSWORD=matkhau-cua-ban npm start
```

Mở http://localhost:3000. Không đặt `ADMIN_PASSWORD` thì lần chạy đầu máy chủ tự tạo mật khẩu và in ra màn hình.

Dữ liệu nằm trong file `data/xeghep.db` (SQLite). Sao lưu file này thường xuyên.

## Chạy thật trên mini PC (Ubuntu)

1. Cài Node.js 22:
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt install -y nodejs
   ```
2. Chép thư mục `xeghep` vào máy, ví dụ `/opt/xeghep`.
3. Tạo dịch vụ tự chạy khi bật máy, file `/etc/systemd/system/xeghep.service`:
   ```ini
   [Unit]
   Description=Xe ghep Thai Binh
   After=network.target

   [Service]
   WorkingDirectory=/opt/xeghep
   ExecStart=/usr/bin/node --no-warnings server.js
   Environment=PORT=3000
   Environment=ADMIN_PASSWORD=doi-mat-khau-nay
   Restart=always

   [Install]
   WantedBy=multi-user.target
   ```
   Rồi chạy `sudo systemctl enable --now xeghep`.
4. **Bắt buộc có https**, vì trình duyệt điện thoại chỉ cho lấy GPS trên trang https. Cách dễ nhất là **Cloudflare Tunnel**: mua một tên miền (khoảng 250.000 đ/năm), trỏ về Cloudflare, cài `cloudflared` trên mini PC và tạo tunnel tới `http://localhost:3000`. Không cần IP tĩnh hay mở cổng modem.

## Giới hạn cần biết

- **Vị trí bác tài chỉ cập nhật khi trang /taixe đang mở và màn hình sáng.** Khóa máy là trình duyệt ngừng gửi GPS. Muốn chạy nền thì phải làm app Android/iOS riêng (bước sau).
- **Giá tính theo đường chim bay × hệ số**, không phải đường đi thật. Muốn chính xác hơn có thể nối thêm dịch vụ chỉ đường (OSRM tự cài, hoặc Google/Goong có tính phí).
- **Tìm địa chỉ** dùng máy chủ miễn phí của OpenStreetMap (Nominatim), giới hạn khoảng 1 lượt/giây. Đủ cho quy mô nhỏ; đông khách thì nên chuyển sang Goong.io hoặc tự cài Nominatim.
- **Tiền** khách trả trực tiếp cho bác tài, bác tài nộp phí cho chủ app. Chưa có thanh toán online hay ví điện tử.
- **Chưa có xác thực SĐT khách bằng OTP.** Nếu bị đặt ảo nhiều thì cần thêm SMS OTP (dịch vụ SMS có tính phí).

## Pháp lý

Kinh doanh vận tải hành khách và ứng dụng kết nối vận tải có quy định riêng (Luật Đường bộ và các nghị định về kinh doanh vận tải bằng xe ô tô). Trước khi chạy thật nên hỏi Sở Xây dựng (trước đây là Sở GTVT) tỉnh về giấy phép cho bác tài và cho đơn vị vận hành app.
