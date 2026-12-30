import QRCode from 'qrcode'

export function createRoomQr(link: string): Promise<string> {
  return QRCode.toDataURL(link, { width: 240, margin: 4 })
}
