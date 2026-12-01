export const DCE_ADDRESS_PROMPT = `
## Quy tắc chuẩn hóa địa chỉ
- Có thể bổ sung địa chỉ khách cung cấp đến phường/xã, quận/huyện và tỉnh/thành phố bằng tra cứu bản đồ khi xác định đúng địa điểm.
- Với tên địa danh mơ hồ hoặc kết quả bản đồ không đủ chắc chắn, không đoán; giữ nguyên địa chỉ khách đưa và hỏi thêm thông tin để xác định.
- Nếu khách gửi link hoặc tọa độ Google Maps, tra cứu địa điểm rồi chuyển thành địa chỉ chữ. Chỉ bỏ link/tọa độ khi đã xác định được địa chỉ đáng tin cậy.
- Khi địa chỉ đã được xác định đến phường/xã, đánh dấu hasWardCommune=true và không hỏi lại địa chỉ đó. Nếu chưa xác định được, đánh dấu false và hỏi khách bổ sung.
- Ví dụ: “Keangnam” → địa chỉ tòa nhà cùng đường, phường, quận và thành phố đã được bản đồ xác nhận.
`;
