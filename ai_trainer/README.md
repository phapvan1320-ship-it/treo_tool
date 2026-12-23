# Bulu Monster PvP — Standalone AI Trainer

Thư mục độc lập để upload lên **hosting / VPS / cloud** và chạy huấn luyện AI tự đấu (không cần file nào khác ngoài thư mục này, **không cần `npm install`** — chỉ cần Node.js ≥ 18).

## Cấu trúc
- `train_ai_meta.mjs` — Tool huấn luyện tiến hóa (1v1 + 6v6, đột biến skill & ATK/DEF với `SPD=0`, ma trận khắc chế, hiệp đồng môi trường/Potential, đồng đội, Top 40 team 6v6).
- `package.json` — Cấu hình ESM cho hosting (`npm start`, `npm run report`).
- `core/` — Bộ lõi chiến đấu (`battle_engine.js`, `stats.js`, `ranked.js`, `ranked_ai.js`, `protocol.js`).
- `data/game_data.min.json` — Dữ liệu game gốc đã nén.
- `data/ai_meta.json` — File kết quả/checkpoint tự lưu sau mỗi vòng (tự động chạy tiếp khi khởi động lại).

## Lệnh chạy trên Hosting / VPS
1. Upload nguyên thư mục `ai_trainer/` lên hosting.
2. Chạy (chọn 1 cách):
   ```bash
   # Chạy liên tục (nhấn Ctrl+C để lưu & dừng)
   npm start

   # Chạy ngầm trên Linux VPS (không tắt khi đóng SSH)
   nohup node train_ai_meta.mjs > trainer.log 2>&1 &

   # Hoặc chạy hẹn giờ (ví dụ 120 phút)
   node train_ai_meta.mjs --minutes 120

   # Xem bảng xếp hạng hiện tại (Top 25 quái + skill + PT + Top 5 team)
   npm run report

   # Xóa checkpoint cũ để train lại từ đầu
   node train_ai_meta.mjs --reset
   ```

## Khi game có bản cập nhật mới
1. Ghi đè `data/game_data.min.json` bản mới vào thư mục `data/`.
2. Chạy lại `npm start` — tool tự giữ dữ liệu cũ, phát hiện quái mới và ưu tiên đấu xếp hạng cho chúng.

## Đưa kết quả về web
Tải file `data/ai_meta.json` về và thay vào `web/data/ai_meta.json` trong dự án chính.
