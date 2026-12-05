/* eslint-disable prettier/prettier */
/*
 * CarryGo partner licence. The licence record (number, verify token, validity)
 * is kept up to date whenever a bike is approved, renewed or removed; the PDF
 * is rendered on demand from current data, so a download is never stale.
 */
const crypto = require('crypto');
const httpStatus = require('http-status');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const ApiError = require('../utils/ApiError');
const { User, DSO, PartnerAsset, PartnerLicence } = require('../models');
const { FRONTEND_URL, audit } = require('./partnerCommon.service');

// Bikes that belong on the licence: approved and still with this partner.
const LICENSED_STATUSES = ['active', 'inactive', 'removal_requested', 'transfer_pending'];

const licensedAssets = (partnerId) =>
  PartnerAsset.find({ partnerId: String(partnerId), approvedAt: { $ne: null }, status: { $in: LICENSED_STATUSES } }).sort({ termExpiry: 1 });

const verifyUrl = (licence) => `${FRONTEND_URL}/licence/${licence.verifyToken}`;

const newLicenceNumber = async () => {
  for (let i = 0; i < 10; i += 1) {
    const number = `CGL-${new Date().getFullYear()}-${String(crypto.randomInt(0, 1000000)).padStart(6, '0')}`;
    // eslint-disable-next-line no-await-in-loop
    if (!(await PartnerLicence.exists({ licenceNumber: number }))) return number;
  }
  throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Could not generate a licence number');
};

/**
 * Creates the licence on the first approval, then refreshes validity and bumps
 * the version on every later change ("re-issued").
 * @returns {Promise<PartnerLicence|null>} null while no bike is approved yet
 */
const syncLicence = async (partnerId, reason = 'update') => {
  const assets = await licensedAssets(partnerId);
  let licence = await PartnerLicence.findOne({ partnerId: String(partnerId) });
  if (!assets.length && !licence) return null;

  const starts = assets.map((a) => a.termStart).filter(Boolean).map((d) => d.getTime());
  const ends = assets.map((a) => a.termExpiry).filter(Boolean).map((d) => d.getTime());
  const validFrom = starts.length ? new Date(Math.min(...starts)) : null;
  const validTo = ends.length ? new Date(Math.max(...ends)) : null;

  if (!licence) {
    licence = await PartnerLicence.create({
      partnerId: String(partnerId),
      licenceNumber: await newLicenceNumber(),
      verifyToken: crypto.randomBytes(18).toString('hex'),
      validFrom,
      validTo,
      issuedAt: new Date(),
    });
    await audit({ actorType: 'system', action: 'licence.issued', targetType: 'licence', targetId: licence.id, partnerId: String(partnerId), meta: { licenceNumber: licence.licenceNumber } });
    return licence;
  }

  licence.validFrom = validFrom;
  licence.validTo = validTo;
  licence.version += 1;
  licence.issuedAt = new Date();
  if (licence.status !== 'revoked') licence.status = assets.length ? 'active' : 'expired';
  await licence.save();
  await audit({ actorType: 'system', action: 'licence.reissued', targetType: 'licence', targetId: licence.id, partnerId: String(partnerId), meta: { reason, version: licence.version } });
  return licence;
};

const assetState = (asset, now = new Date()) => {
  if (asset.locked) return 'locked';
  if (asset.status === 'removal_requested') return 'removal_requested';
  if (!asset.termExpiry || asset.termExpiry <= now) return 'expired';
  return 'valid';
};

const typeLabel = (t) => ({ motorcycle: 'Motorcycle', truck_van: 'Truck / Van', sedan_suv: 'Sedan / SUV' }[t] || t);
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos' }) : '—');

/** Overall licence state for the public check. */
const licenceState = (licence, dso, assets, now = new Date()) => {
  if (licence.status === 'revoked' || (dso && dso.partnerStatus === 'removed')) return 'revoked';
  if (dso && dso.partnerStatus === 'locked') return 'locked';
  if (!assets.some((a) => assetState(a, now) === 'valid')) return 'expired';
  return 'valid';
};

/**
 * Public verification (the QR on the licence links here). Plates only: no
 * chassis/engine numbers or personal contact details are exposed.
 */
const verifyLicence = async (token) => {
  const licence = await PartnerLicence.findOne({ verifyToken: String(token) });
  if (!licence) throw new ApiError(httpStatus.NOT_FOUND, 'This licence could not be found. It may be fake.');
  const [dso, assets] = await Promise.all([DSO.findOne({ userId: licence.partnerId }), licensedAssets(licence.partnerId)]);
  const now = new Date();
  return {
    licenceNumber: licence.licenceNumber,
    businessName: (dso && (dso.businessName || dso.companyName)) || 'CarryGo partner',
    areaOfOperation: dso && dso.areaOfOperation,
    state: licenceState(licence, dso, assets, now),
    version: licence.version,
    issuedAt: licence.issuedAt,
    validFrom: licence.validFrom,
    validTo: licence.validTo,
    assets: assets.map((a) => ({
      plateNumber: a.plateNumber,
      assetType: a.assetType,
      brand: a.brand,
      colour: a.colour,
      validTo: a.termExpiry,
      state: assetState(a, now),
    })),
  };
};

/**
 * Renders the licence PDF.
 * @returns {Promise<{buffer: Buffer, filename: string}>}
 */
const renderLicencePdf = async (partnerId) => {
  const licence = await PartnerLicence.findOne({ partnerId: String(partnerId) });
  if (!licence) throw new ApiError(httpStatus.NOT_FOUND, 'Your licence is generated when your first bike is approved');
  const [user, dso, assets] = await Promise.all([
    User.findById(partnerId),
    DSO.findOne({ userId: String(partnerId) }),
    licensedAssets(partnerId),
  ]);
  const url = verifyUrl(licence);
  const qr = await QRCode.toBuffer(url, { margin: 1, width: 240, errorCorrectionLevel: 'M' });
  const state = licenceState(licence, dso, assets);

  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `CarryGo Licence ${licence.licenceNumber}` } });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', resolve));

  const blue = '#0048AE';
  const muted = '#475569';
  doc.rect(0, 0, doc.page.width, 8).fill('#E8622A');
  doc.fillColor(blue).font('Helvetica-Bold').fontSize(24).text('CarryGo', 48, 40);
  doc.fillColor('#0f172a').fontSize(16).text('Partner Licence', 48, 70);
  doc.image(qr, doc.page.width - 48 - 110, 36, { width: 110 });
  doc.fillColor(muted).font('Helvetica').fontSize(8).text('Scan to verify', doc.page.width - 48 - 110, 150, { width: 110, align: 'center' });

  const row = (label, value, y) => {
    doc.fillColor(muted).font('Helvetica').fontSize(10).text(label, 48, y);
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(11).text(value || '—', 190, y, { width: 260 });
  };
  let y = 120;
  row('Licence number', licence.licenceNumber, y); y += 20;
  row('Partner', (dso && (dso.businessName || dso.companyName)) || '', y); y += 20;
  row('Owner', user ? `${user.firstName || ''} ${user.lastName || ''}`.trim() : '', y); y += 20;
  row('Area of operation', { island: 'Island', mainland: 'Mainland' }[dso && dso.areaOfOperation] || '', y); y += 20;
  row('Valid from', fmtDate(licence.validFrom), y); y += 20;
  row('Valid to', fmtDate(licence.validTo), y); y += 20;
  row('Issued', `${fmtDate(licence.issuedAt)} (version ${licence.version})`, y); y += 20;
  row('Status', { valid: 'Valid', expired: 'Expired', locked: 'Locked', revoked: 'Revoked' }[state], y); y += 34;

  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(13).text(`Licensed vehicles (${assets.length})`, 48, y); y += 22;
  const cols = [
    { label: 'Plate', x: 48, w: 80 },
    { label: 'Type', x: 128, w: 80 },
    { label: 'Chassis no.', x: 208, w: 125 },
    { label: 'Engine no.', x: 333, w: 115 },
    { label: 'Valid to', x: 448, w: 100 },
  ];
  const header = () => {
    doc.rect(48, y - 4, doc.page.width - 96, 18).fill('#F1F5F9');
    doc.fillColor(muted).font('Helvetica-Bold').fontSize(9);
    cols.forEach((c) => doc.text(c.label, c.x + 4, y, { width: c.w - 8 }));
    y += 20;
  };
  header();
  doc.font('Helvetica').fontSize(9);
  assets.forEach((a) => {
    if (y > doc.page.height - 90) { doc.addPage(); y = 60; header(); doc.font('Helvetica').fontSize(9); }
    const values = [a.plateNumber, typeLabel(a.assetType), a.chassisNumber, a.engineNumber, fmtDate(a.termExpiry)];
    doc.fillColor(assetState(a) === 'valid' ? '#0f172a' : '#B91C1C');
    cols.forEach((c, i) => doc.text(values[i] || '—', c.x + 4, y, { width: c.w - 8 }));
    y += 18;
    doc.moveTo(48, y - 4).lineTo(doc.page.width - 48, y - 4).strokeColor('#E2E8F0').lineWidth(0.5).stroke();
  });
  if (!assets.length) { doc.fillColor(muted).text('No vehicles are currently licensed.', 52, y); y += 18; }

  doc.fillColor(muted).font('Helvetica').fontSize(8).text(
    `This licence is generated automatically by CarryGo and is only valid while the details at ${url} match. ` +
      'Vehicles shown in red are expired, locked or awaiting removal.',
    48, doc.page.height - 70, { width: doc.page.width - 96 }
  );
  doc.end();
  await done;
  return { buffer: Buffer.concat(chunks), filename: `${licence.licenceNumber}.pdf` };
};

const getLicenceSummary = async (partnerId) => {
  const licence = await PartnerLicence.findOne({ partnerId: String(partnerId) });
  if (!licence) return null;
  return {
    licenceNumber: licence.licenceNumber,
    version: licence.version,
    issuedAt: licence.issuedAt,
    validFrom: licence.validFrom,
    validTo: licence.validTo,
    status: licence.status,
    verifyUrl: verifyUrl(licence),
  };
};

module.exports = { syncLicence, verifyLicence, renderLicencePdf, getLicenceSummary, licensedAssets };
