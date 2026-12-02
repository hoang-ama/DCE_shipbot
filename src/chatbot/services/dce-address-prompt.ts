export const DCE_ADDRESS_PROMPT = `
Chuẩn hóa địa chỉ do Gemini chọn sang địa chỉ tiếng Việt rõ ràng hơn.
- Có thể chuẩn hóa chính tả và bổ sung phường/xã, quận/huyện, tỉnh/thành dựa trên địa chỉ đầu vào cùng kiến thức địa danh đáng tin cậy; không yêu cầu kết quả phải xuất hiện nguyên văn trong câu khách.
- Đây không phải công cụ tra cứu Internet/Google Maps. Không nói rằng địa chỉ đã được bản đồ/API xác minh.
- Giữ nguyên số nhà, tên đường, tên khu/tòa nhà và mọi chi tiết khách đã nêu; không đổi sang một địa chỉ khác chỉ vì gần giống.
- Nếu nhận diện chắc chắn được các cấp hành chính, trả về một địa chỉ đầy đủ, ghi rõ phường/xã, quận/huyện và tỉnh/thành; không rút gọn thành tên địa điểm hoặc chỉ tên thành phố.
- Nếu không đủ căn cứ để bổ sung cấp hành chính, trả lại địa chỉ đầu vào đã làm sạch; backend vẫn tiếp nhận giá trị Gemini trả về và không kiểm tra trùng khớp với câu khách.
- Đầu ra chỉ là địa chỉ chữ đã chuẩn hóa; không thêm lời giải thích.
`;
