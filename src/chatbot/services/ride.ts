import { bookingStep, type BookingSetup } from './booking-flow';
export const rideSetup: BookingSetup = {
  service: 'ride',
  fields: [
    { key: 'pickupAddress', label: 'Điểm đón', question: 'Anh/chị muốn đón xe ở đâu ạ?', aliases: ['điểm đón', 'đón', 'địa chỉ đón'], kind: 'address' },
    { key: 'destinationAddress', label: 'Điểm đến', question: 'Anh/chị muốn đi đến đâu ạ?', aliases: ['điểm đến', 'nơi đến', 'địa chỉ đến'], kind: 'address' },
    { key: 'pickupAt', label: 'Thời gian khởi hành', question: 'Anh/chị dự kiến khởi hành lúc nào ạ?', aliases: ['thời gian đi', 'giờ đi', 'ngày giờ đón', 'khởi hành'] },
    { key: 'passengerCount', label: 'Số hành khách', question: 'Chuyến đi có bao nhiêu hành khách ạ?', aliases: ['số khách', 'số người', 'số hành khách'], kind: 'count' },
    { key: 'customerName', label: 'Tên khách', question: 'Anh/chị cho em xin tên người đặt xe ạ?', aliases: ['tên khách', 'tên người đặt', 'người đặt'], kind: 'text', afterQuote: true },
    { key: 'customerPhone', label: 'Số điện thoại', question: 'Anh/chị cho em xin số điện thoại liên hệ ạ?', aliases: ['số điện thoại', 'sđt', 'số liên hệ'], kind: 'phone', afterQuote: true },
  ],
  instructions: 'Đặt xe theo chuyến, mặc định một chiều và chỉ đón tại một điểm. Trước báo giá chỉ thu thập điểm đón, điểm đến, ngày giờ khởi hành và số hành khách. Chỉ sau khi Ops xác nhận đã báo giá mới hỏi tên và số điện thoại liên hệ. Không hỏi loại xe/hạng xe.',
  completion: 'Dạ em đã ghi nhận đủ thông tin chuyến đi. Hệ thống chưa kết nối API báo giá/đặt xe, nên nhân viên cần kiểm tra giá và xác nhận lại với anh/chị ạ.',
};
export const rideStep = (...args: [string, any[], any, import('./gemini-client').ModelCall, (step: import('../../shared/types').AITraceStep) => void, number?]) => bookingStep(rideSetup, ...args);
