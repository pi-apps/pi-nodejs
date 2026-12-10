export interface PaymentArgs {
  amount: number;
  memo: string;
  metadata: object;
  uid: string;
}

export interface TransactionData {
  amount: number;
  paymentIdentifier: string;
  fromAddress: string;
  toAddress: string;
}

export type NetworkPassphrase = "Pi Network" | "Pi Testnet";

// A transaction sent for a payment, as an app stored it from an earlier PiPaymentError: its txid and maxTime, or its
// signed envelope (envelopeXdr). cancelPayment checks it on Horizon before cancelling, e.g. after a restart.
export type SentTransaction =
  | { txid: string; maxTime: number; envelopeXdr?: undefined }
  | { envelopeXdr: string; txid?: string; maxTime?: number };
export type Direction = "user_to_app" | "app_to_user";

export interface PaymentDTO {
  identifier: string;
  user_uid: string;
  amount: number;
  memo: string;
  metadata: object;
  from_address: string;
  to_address: string;
  direction: Direction;
  status: {
    developer_approved: boolean;
    transaction_verified: boolean;
    developer_completed: boolean;
    cancelled: boolean;
    user_cancelled: boolean;
  };
  transaction: {
    txid: string;
    verified: boolean;
    _link: string;
  } | null;
  created_at: string;
  network: NetworkPassphrase;
}
