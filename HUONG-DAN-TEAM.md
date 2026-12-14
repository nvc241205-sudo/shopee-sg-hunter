# Shopee Singapore Team Intel v2.1 — Giao Việc Muse AI (MCP) & Đa Chrome Server

Hệ thống chuyên biệt 100% cho **Shopee Singapore (`shopee.sg` & `affiliate.shopee.sg`, tiền tệ `SGD`)**, kết hợp:
1. **Bảng Giao Việc & MCP Server cho Meta Muse AI** (`/mcp` & `/mcp/sse`).
2. **Bộ Khởi Tạo Đa Chrome Chạy Ngay Trong Server** (`chrome-manager.js` — mỗi Chrome riêng Profile, riêng Proxy, nạp tự động Extension qua CDP, chạy ngầm Headless hoặc mở cửa sổ trực tiếp).
3. **Shopee SG Extension v2.1** (bắt API từ `document_start`, cuộn trang mượt như người thật + quét kép API/DOM, không xin quyền `cookies`, tự bắn Webhook sang n8n).

---

## 1. Khởi động Server & Web Dashboard

- **Trên máy Windows**: Bấm đúp `start-server.bat` → Mở trình duyệt vào `http://localhost:8787`.
- **Trên VPS Linux (Docker chạy sẵn Chromium ngầm + PostgreSQL)**:
  ```bash
  docker compose up -d
  ```

---

## 2. Khởi tạo Nhiều Chrome Chạy Trong Server (Tab `🌐 Đa Chrome Trong Server`)

1. Mở `http://localhost:8787` → chuyển sang tab **🌐 Đa Chrome Trong Server**.
2. Chọn số lượng Chrome muốn bật (ví dụ `3` hoặc `5`), dán danh sách Proxy Singapore (nếu có), giữ tick **Chạy ngầm hoàn toàn trong Server (`Headless`)** → bấm **🚀 Khởi Tạo & Bật Dàn Chrome Ngay**.
3. Trong vòng ~2 giây, toàn bộ các tiến trình Chrome sẽ tự nạp sẵn Extension `d:\shopee-team-intel\extension`, tự định danh (`CHROME-SG-01`, `CHROME-SG-02`...) và báo **🟢 Worker Online**.
4. **Mẹo đăng nhập Shopee / Giải CAPTCHA**: Bấm nút **🖥️ Cửa sổ** trên dòng Chrome bất kỳ để mở đúng Profile đó lên màn hình đăng nhập `shopee.sg` / `affiliate.shopee.sg`, đăng nhập xong bấm lại **▶ Chạy ngầm** (phiên đăng nhập được giữ nguyên trong `data/chrome-profiles/`). Có nút **📸 Xem màn hình** để soi trực tiếp Chrome đang chạy ngầm.

---

## 3. Kết nối Meta Muse (Web / App) & Giao Việc Săn Link (Tab `🤖 Giao Việc Muse AI`)

1. **Kết nối MCP vào Meta Muse**:
   - Nếu Server đặt trên VPS có domain HTTPS: copy URL `https://<domain-cua-ban>/mcp` ở hộp **Kết Nối Meta Muse Qua MCP** trên Dashboard dán thẳng vào mục Custom MCP Connector của Meta Muse.
   - Nếu Server chạy ở máy cá nhân (`localhost:8787`): bật 1 tunnel miễn phí (ví dụ `cloudflared tunnel --url http://localhost:8787` hoặc `ngrok http 8787`) để lấy link `https://.../mcp` dán vào Meta Muse Web/App.
2. **Lên danh sách việc trên Dashboard**:
   - Điền **Tiêu đề** & **Mô tả ngách** (VD: *"Tìm kệ lưu trữ bếp & phòng tắm cho căn hộ HDB Singapore, giá S$10–S$45, bán chạy ≥ 20 đơn/tháng, loại bỏ phụ kiện ốc vít lẻ"*), đặt mục tiêu số lượng link (VD: `150 link`) → bấm **🤖 Đưa Vào Hàng Đợi Giao Muse AI**.
3. **Kích hoạt Muse tự chạy**:
   - Bấm **📋 Copy Lệnh Giao Muse** trên Dashboard rồi gửi vào khung chat của Meta Muse.
   - Muse sẽ tự động:
     1. Gọi `muse_get_next_task` đọc yêu cầu ngách.
     2. Gọi `muse_manage_chrome_fleet` tự bật Chrome trong Server nếu chưa có Chrome nào chạy.
     3. Tự nghĩ bộ từ khoá tiếng Anh thị trường Singapore → gọi `muse_browse_search_sg` điều khiển Chrome + Extension cuộn trang như người thật và hút toàn bộ link sản phẩm.
     4. Phát hiện các Shop bán chạy từ kết quả tìm kiếm → gọi `muse_explore_shop_sg` vào thẳng Shop đó gom thêm link SP chủ lực.
     5. Tự lọc bỏ các link sai ngách (`muse_exclude_irrelevant_links`) và chốt bàn giao (`muse_complete_task`).
4. **Lấy kết quả**:
   - Ngay trên thẻ nhiệm vụ ở Dashboard, bấm **🔗 Xem & Copy Link**, tải **⬇ .TXT** (danh sách link thuần), **⬇ .CSV** (link kèm giá `SGD`, lượt bán, điểm cơ hội), hoặc để hệ thống tự động bắn thẳng sang **Webhook n8n**!
