import { bookingStep, type BookingSetup } from './booking-flow';
export const rideSetup: BookingSetup = {
  service: 'ride',
  fields: [
    { key: 'pickupAddress', label: 'Điểm đón', question: 'Anh/chị muốn đón xe ở đâu ạ?', aliases: ['điểm đón', 'đón', 'địa chỉ đón'], kind: 'address' },
    { key: 'destinationAddress', label: 'Điểm đến', question: 'Anh/chị muốn đi đến đâu ạ?', aliases: ['điểm đến', 'nơi đến', 'địa chỉ đến'], kind: 'address' },
    { key: 'pickupAt', label: 'Thời gian khởi hành', question: 'Anh/chị dự kiến khởi hành lúc nào ạ?', aliases: ['thời gian', 'thời gian đi', 'giờ đi', 'ngày giờ đón', 'khởi hành'] },
    { key: 'passengerCount', label: 'Số hành khách', question: 'Chuyến đi có bao nhiêu hành khách ạ?', aliases: ['số khách', 'số người', 'số hành khách'], kind: 'count' },
    { key: 'customerName', label: 'Tên khách', question: 'Anh/chị cho em xin tên người đặt xe ạ?', aliases: ['tên khách', 'tên người đặt', 'người đặt'], kind: 'text', afterQuote: true },
    { key: 'customerPhone', label: 'Số điện thoại', question: 'Anh/chị cho em xin số điện thoại liên hệ ạ?', aliases: ['số điện thoại', 'sđt', 'số liên hệ'], kind: 'phone', afterQuote: true },
  ],
  instructions: 'Đây là dịch vụ CHỞ NGƯỜI theo chuyến (Ride), không phải chuyển phát hay giao hàng. Chỉ thu thập và xử lý các trường của Ride: pickupAddress là địa chỉ đón hành khách; destinationAddress là nơi đưa hành khách đến; pickupAt là ngày giờ khởi hành; passengerCount là số hành khách. Phân biệt rõ địa chỉ đón với địa chỉ đến, không đưa thời gian hoặc số người vào địa chỉ. Nếu khách trả lời ngắn, chỉ dùng trường bot vừa hỏi để hiểu câu trả lời; tin nhắn mới nhất của khách là bằng chứng trích xuất, không lấy câu chữ bot hoặc dữ liệu cũ làm dữ kiện mới. Mặc định chuyến một chiều, một điểm đón; không tự hỏi loại xe/hạng xe. Trước khi Ops xác nhận đã báo giá, chỉ hỏi điểm đón, điểm đến, ngày giờ khởi hành và số hành khách; tuyệt đối chưa hỏi tên hoặc số điện thoại. Mỗi lượt chỉ hỏi tối đa hai trường còn thiếu. Không nhắc lấy hàng, giao hàng, hàng hóa, người gửi/người nhận hay chuyển phát.',
  completion: 'Dạ em đã ghi nhận đủ thông tin chuyến đi. Hệ thống chưa kết nối API báo giá/đặt xe, nên nhân viên cần kiểm tra giá và xác nhận lại với anh/chị ạ.',
};
export const rideStep = (...args: [string, any[], any, import('./gemini-client').ModelCall, (step: import('../../shared/types').AITraceStep) => void]) => bookingStep(rideSetup, ...args);
