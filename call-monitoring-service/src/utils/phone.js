export function normalizeVietnamPhone(value) {
  if (typeof value !== 'string') throw new Error('Số điện thoại phải là chuỗi.');
  let digits = value.replace(/[\s().-]/g, '');
  if (/^00\d{9}$/.test(digits)) digits = digits.slice(1); // Asterisk prefix: 0034... -> 034...
  else if (/^(?:\+84|84)\d{9}$/.test(digits)) digits = `0${digits.replace(/^\+?84/, '')}`;
  if (!/^0\d{9}$/.test(digits)) throw new Error('Số điện thoại Việt Nam không hợp lệ.');
  return digits;
}
