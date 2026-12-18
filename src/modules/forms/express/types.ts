export type WeightUnit = 'kg' | 'g' | 'lạng' | 'yến' | 'tạ' | 'tấn';

export interface ExpressFormDimensions {
  length: number | null;
  width: number | null;
  height: number | null;
}

export interface ExpressFormItem {
  id: string;
  name: string;
  quantity: number | null;
  weight: number | null;
  weightUnit: WeightUnit;
  dimensions: ExpressFormDimensions | null;
}

export interface ExpressFormInput {
  pickup: string;
  destination: string;
  items: ExpressFormItem[];
  deliveryTime: string;
  notes: string;
  /** Internal resolution reference shared by chat and the linked form. */
  addressResolution?: Partial<Record<'pickup' | 'destination', ExpressAddressResolutionState>>;
}

export interface FormValidationIssue {
  field: string;
  code: string;
  message: string;
}

export interface FormValidationResult {
  status: 'VALID' | 'NEED_CLARIFICATION';
  accepted: Record<string, unknown>;
  rejected: FormValidationIssue[];
}

export interface ExpressAddressResolutionState {
  rawAddress: string;
  normalizedAddress: string | null;
  /** Province/city used by Pricing Engine; null means customer must clarify. */
  city?: string | null;
  status: 'RESOLVED' | 'UNRESOLVED' | 'ERROR';
  source: string;
  reason?: string;
  issue?: FormValidationIssue;
  /** Original allowlisted Google Maps URL when the saved value includes display text. */
  googleMapsUrl?: string;
  placeName?: string | null;
  vietmapAddress?: string | null;
  apiVerified?: boolean;
  /** Text-address detail validation, independent of province resolution. */
  detailValidation?: { status: 'VALID' | 'NEEDS_CLARIFICATION' | 'ERROR'; requirement: string; address: string; contextKey?: string };
}
