import type { FieldDefinition } from '../types';
export const CUSTOMER_FIELDS: FieldDefinition[] = [
  { key: 'customer.name', label: 'Tên khách', required: false, question: 'Anh/chị cho em xin tên người đặt xe ạ?' },
  { key: 'customer.phone', label: 'Số điện thoại', required: false, question: 'Cho em xin số điện thoại liên hệ ạ?' },
];
