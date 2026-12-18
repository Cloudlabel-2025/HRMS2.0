import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  operationId: { type: String, required: true },
  digest: { type: String, required: true },
  result: { type: mongoose.Schema.Types.Mixed, required: true },
}, { timestamps: true, autoCreate: false, autoIndex: false });
schema.index({ userId: 1, operationId: 1 }, { unique: true });
// Receipts deliberately do not expire: an old pending client must not duplicate a request.
export default mongoose.models.DesktopReceipt || mongoose.model('DesktopReceipt', schema);
