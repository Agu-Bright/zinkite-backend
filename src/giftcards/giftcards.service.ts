/**
 * Gift Cards Service
 * Handles all gift card related business logic including brands, categories, rates, and trades
 */
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel, InjectConnection } from '@nestjs/mongoose';
import { Model, Connection, Types } from 'mongoose';
import {
  GiftCardBrand,
  GiftCardBrandDocument,
  BrandStatus,
} from './schemas/gift-card-brand.schema';
import {
  GiftCardCategory,
  GiftCardCategoryDocument,
  CategoryStatus,
} from './schemas/gift-card-category.schema';
import {
  GiftCardRate,
  GiftCardRateDocument,
  RateStatus,
} from './schemas/gift-card-rate.schema';
import {
  GiftCardTrade,
  GiftCardTradeDocument,
  TradeStatus,
  TradeType,
} from './schemas/gift-card-trade.schema';
import { WalletService } from '../wallet/wallet.service';
import {
  TransactionCategory,
  TransactionSource,
} from '../wallet/schemas/wallet-transaction.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { EmailService } from '../email/email.service';
import { SettingsService } from '../settings/settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  CreateBrandDto,
  UpdateBrandDto,
  BrandQueryDto,
  CreateCategoryDto,
  UpdateCategoryDto,
  CategoryQueryDto,
  CreateRateDto,
  UpdateRateDto,
  RateQueryDto,
  BulkAdjustRatesDto,
  BulkRateMode,
  BulkAdjustRatesResponse,
  BulkSetRatesDto,
  BulkSetRatesResponse,
  SubmitTradeDto,
  ReviewTradeDto,
  TradeQueryDto,
  CalculatedRateResponse,
  MakeOfferDto,
  RespondToOfferDto,
} from './dto';
import { generateReference, paginate, calculateSkip, toKobo, toNaira } from '../common/utils/helpers';
import { PaginatedResult } from '../common/dto/pagination.dto';

@Injectable()
export class GiftCardsService implements OnModuleInit {
  private readonly logger = new Logger(GiftCardsService.name);

  constructor(
    @InjectModel(GiftCardBrand.name)
    private readonly brandModel: Model<GiftCardBrandDocument>,
    @InjectModel(GiftCardCategory.name)
    private readonly categoryModel: Model<GiftCardCategoryDocument>,
    @InjectModel(GiftCardRate.name)
    private readonly rateModel: Model<GiftCardRateDocument>,
    @InjectModel(GiftCardTrade.name)
    private readonly tradeModel: Model<GiftCardTradeDocument>,
    @InjectConnection()
    private readonly connection: Connection,
    private readonly walletService: WalletService,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    private readonly emailService: EmailService,
    private readonly settingsService: SettingsService,
    private readonly notificationsService: NotificationsService,
  ) {}

  /**
   * Fire-and-forget admin email alert for user-facing events. Never throws;
   * always resolves so it can be safely dropped into a service method.
   */
  private async notifyAdminsOfEvent(
    subject: string,
    title: string,
    rows: Array<{ label: string; value: string }>,
    opts: { description?: string; reference?: string } = {},
  ): Promise<void> {
    try {
      const recipients = await this.settingsService.getAdminAlertEmails();
      if (recipients.length === 0) return;
      await this.emailService.sendAdminEventAlert({
        recipients,
        subject,
        title,
        description: opts.description,
        rows,
        reference: opts.reference,
      });
    } catch (err) {
      this.logger.warn(`Admin alert for '${subject}' failed: ${(err as Error).message}`);
    }
  }

  /**
   * Fix any existing rates where categoryId was stored as a string instead of ObjectId.
   * This runs once on startup and ensures all rate queries work correctly.
   */
  async onModuleInit() {
    try {
      const db = this.connection.db;
      if (!db) return;
      const ratesCol = db.collection('giftcardrates');
      const allRates = await ratesCol.find({}).toArray();
      let fixed = 0;
      for (const rate of allRates) {
        if (typeof rate.categoryId === 'string') {
          await ratesCol.updateOne(
            { _id: rate._id },
            { $set: { categoryId: new Types.ObjectId(rate.categoryId) } },
          );
          fixed++;
        }
      }
      if (fixed > 0) {
        this.logger.log(`Fixed ${fixed} rate(s) with string categoryId → ObjectId`);
      }
    } catch (err) {
      this.logger.warn(`Rate data migration check failed: ${err}`);
    }
  }

  // ============================================
  // BRAND OPERATIONS
  // ============================================

  /**
   * Create a new gift card brand
   */
  async createBrand(dto: CreateBrandDto): Promise<GiftCardBrand> {
    // Check for duplicate name or slug among active brands
    const existingBrand = await this.brandModel.findOne({
      status: BrandStatus.ACTIVE,
      $or: [
        { name: { $regex: new RegExp(`^${dto.name}$`, 'i') } },
        { slug: dto.slug },
      ],
    });

    if (existingBrand) {
      throw new ConflictException('Brand with this name or slug already exists');
    }

    const brand = new this.brandModel(dto);
    return brand.save();
  }

  /**
   * Get all brands with pagination and filters
   */
  async getBrands(query: BrandQueryDto): Promise<PaginatedResult<GiftCardBrand>> {
    const filter: any = {};

    if (query.status) {
      filter.status = query.status;
    }

    if (query.featured !== undefined) {
      filter.isFeatured = query.featured;
    }

    if (query.search) {
      filter.$text = { $search: query.search };
    }

    const total = await this.brandModel.countDocuments(filter);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const brands = await this.brandModel
      .find(filter)
      .sort({ sortOrder: 1, name: 1 })
      .skip(calculateSkip(page, limit))
      .limit(limit);

    return paginate(brands, total, page, limit);
  }

  /**
   * Get active brands only (for public API)
   */
  async getActiveBrands(): Promise<GiftCardBrand[]> {
    return this.brandModel
      .find({ status: BrandStatus.ACTIVE })
      .sort({ sortOrder: 1, name: 1 });
  }

  /**
   * Public: active brands + one representative rate per brand.
   *
   * Powers the home-screen brand list on mobile so it shows the rate next to
   * each brand at a glance. Structure matches Cardviro's `/brands/with-rates`
   * so the mobile code that reads `maxRate` works without a shape change.
   *
   * Implementation: three simple queries + an in-memory join. The collections
   * are small (a few brands, tens of categories, tens of rates), so no
   * aggregation pipeline is warranted — and JS-side joins are obviously
   * correct in a way $lookup with nested pipelines historically hasn't been.
   */
  async getActiveBrandsWithBestRate(): Promise<
    Array<{
      id: string;
      name: string;
      slug: string;
      logoUrl?: string;
      isFeatured: boolean;
      maxRate: number | null;
      minRate: number | null;
    }>
  > {
    const brands = await this.brandModel
      .find({ status: BrandStatus.ACTIVE })
      .sort({ sortOrder: 1, name: 1 })
      .lean();

    if (brands.length === 0) return [];

    const categories = await this.categoryModel
      .find({ status: CategoryStatus.ACTIVE })
      .select('_id brandId')
      .lean();

    const rates = await this.rateModel
      .find({ status: RateStatus.ACTIVE })
      .select('categoryId rate')
      .lean();

    // categoryId → brandId
    const catToBrand = new Map<string, string>();
    for (const c of categories) {
      catToBrand.set(String(c._id), String(c.brandId));
    }

    // brandId → first rate we encounter for any of its categories.
    // The home-screen row just needs ONE rate per brand for display; the
    // per-category picker fetches the exact per-category rate separately.
    const rateByBrand = new Map<string, number>();
    for (const r of rates) {
      const brandId = catToBrand.get(String(r.categoryId));
      if (!brandId) continue;
      if (rateByBrand.has(brandId)) continue;
      rateByBrand.set(brandId, r.rate);
    }

    return brands.map((b: any) => {
      const rate = rateByBrand.get(String(b._id)) ?? null;
      return {
        id: String(b._id),
        name: b.name,
        slug: b.slug,
        logoUrl: b.logoUrl,
        isFeatured: !!b.isFeatured,
        // Cardviro-compatible field names — same value in both since we're
        // returning a single representative rate, not a range.
        maxRate: rate,
        minRate: rate,
      };
    });
  }

  /**
   * Get a single brand by ID
   */
  async getBrandById(id: string): Promise<GiftCardBrand> {
    const brand = await this.brandModel.findById(id);
    if (!brand) {
      throw new NotFoundException('Brand not found');
    }
    return brand;
  }

  /**
   * Update a brand
   */
  async updateBrand(id: string, dto: UpdateBrandDto): Promise<GiftCardBrand> {
    // Check for duplicate name or slug if being updated
    if (dto.name || dto.slug) {
      const existingBrand = await this.brandModel.findOne({
        _id: { $ne: id },
        status: BrandStatus.ACTIVE,
        $or: [
          ...(dto.name ? [{ name: { $regex: new RegExp(`^${dto.name}$`, 'i') } }] : []),
          ...(dto.slug ? [{ slug: dto.slug }] : []),
        ],
      });

      if (existingBrand) {
        throw new ConflictException('Brand with this name or slug already exists');
      }
    }

    const brand = await this.brandModel.findByIdAndUpdate(
      id,
      { $set: dto },
      { new: true },
    );

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    return brand;
  }

  /**
   * Delete a brand (soft delete by setting status to INACTIVE)
   */
  async deleteBrand(id: string): Promise<void> {
    const brand = await this.brandModel.findByIdAndDelete(id);

    if (!brand) {
      throw new NotFoundException('Brand not found');
    }
  }

  // ============================================
  // CATEGORY OPERATIONS
  // ============================================

  /**
   * Create a new category
   */
  async createCategory(dto: CreateCategoryDto): Promise<GiftCardCategory> {
    // Verify brand exists and is active
    const brand = await this.brandModel.findById(dto.brandId);
    if (!brand) {
      throw new NotFoundException('Brand not found');
    }

    // Check for duplicate slug within brand (active only)
    const existingCategory = await this.categoryModel.findOne({
      brandId: dto.brandId,
      slug: dto.slug,
      status: CategoryStatus.ACTIVE,
    });

    if (existingCategory) {
      throw new ConflictException('Category with this slug already exists for this brand');
    }

    // Validate value ranges
    if (dto.minValue >= dto.maxValue) {
      throw new BadRequestException('Minimum value must be less than maximum value');
    }

    // Explicitly cast brandId to ObjectId. Mongoose *should* auto-cast the
    // string DTO field based on the schema, but historically some categories
    // in this DB have been persisted with a string-typed brandId (see the
    // diagnose-brandid-link.js script), which then can't be filtered by the
    // ObjectId-cast admin query. Casting here guarantees the stored BSON
    // type is correct.
    const category = new this.categoryModel({
      ...dto,
      brandId: new Types.ObjectId(dto.brandId),
    });
    return category.save();
  }

  /**
   * Get categories with pagination and filters
   */
  async getCategories(query: CategoryQueryDto): Promise<PaginatedResult<GiftCardCategory>> {
    const filter: any = {};

    if (query.brandId) {
      // Match both BSON types — some legacy categories were persisted with a
      // string brandId instead of ObjectId (fixed on write path by createCategory,
      // and normalised for existing rows by scripts/fix-string-brandids.js).
      if (Types.ObjectId.isValid(query.brandId)) {
        filter.$or = [
          { brandId: new Types.ObjectId(query.brandId) },
          { brandId: query.brandId },
        ];
      } else {
        filter.brandId = query.brandId;
      }
    }

    if (query.status) {
      filter.status = query.status;
    }

    if (query.cardType) {
      filter.cardType = query.cardType;
    }

    const total = await this.categoryModel.countDocuments(filter);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const categories = await this.categoryModel
      .find(filter)
      .populate('brandId', 'name slug logoUrl')
      .sort({ sortOrder: 1, name: 1 })
      .skip(calculateSkip(page, limit))
      .limit(limit);

    return paginate(categories, total, page, limit);
  }

  /**
   * Get active categories for a brand (public API)
   *
   * IMPORTANT: brandId MUST be cast to ObjectId explicitly. Although Mongoose
   * usually auto-casts string query params based on the schema type, in this
   * DB a mix of legacy categories (brandId stored as string — created via
   * admin UI before the schema was fully enforced) and seeded categories
   * (brandId stored as ObjectId) exist side-by-side. Without an explicit
   * cast, the string comparison silently matches ONLY the string-brandId
   * docs and drops the ObjectId-brandId ones — which is exactly why the
   * mobile app was seeing "no categories" while the admin (which uses the
   * sibling `getCategories()` method that already casts explicitly at
   * line ~269) was showing the real data.
   */
  async getActiveCategories(brandId: string): Promise<GiftCardCategory[]> {
    if (!Types.ObjectId.isValid(brandId)) {
      return [];
    }
    // Match BOTH forms: legacy string-brandId docs AND properly-cast ObjectId docs.
    // The DB has a mix until fix-string-brandids.js is run on production.
    const oid = new Types.ObjectId(brandId);
    return this.categoryModel
      .find({
        $or: [
          { brandId: oid },
          { brandId: brandId },
        ],
        status: CategoryStatus.ACTIVE,
      })
      .sort({ sortOrder: 1, name: 1 });
  }

  /**
   * Get a single category by ID
   */
  async getCategoryById(id: string): Promise<GiftCardCategory> {
    const category = await this.categoryModel
      .findById(id)
      .populate('brandId', 'name slug logoUrl');

    if (!category) {
      throw new NotFoundException('Category not found');
    }
    return category;
  }

  /**
   * Update a category
   */
  async updateCategory(id: string, dto: UpdateCategoryDto): Promise<GiftCardCategory> {
    if (dto.minValue !== undefined && dto.maxValue !== undefined) {
      if (dto.minValue >= dto.maxValue) {
        throw new BadRequestException('Minimum value must be less than maximum value');
      }
    }

    const category = await this.categoryModel.findByIdAndUpdate(
      id,
      { $set: dto },
      { new: true },
    );

    if (!category) {
      throw new NotFoundException('Category not found');
    }

    return category;
  }

  /**
   * Delete a category
   */
  async deleteCategory(id: string): Promise<void> {
    const category = await this.categoryModel.findByIdAndDelete(id);

    if (!category) {
      throw new NotFoundException('Category not found');
    }
  }

  // ============================================
  // RATE OPERATIONS
  // ============================================

  /**
   * Create a new rate
   */
  /**
   * Build a filter that matches categoryId regardless of stored BSON type (String or ObjectId).
   * Mongoose auto-casting can fail if data was saved with the wrong type.
   */
  private categoryIdFilter(id: string): any {
    try {
      return { $in: [id, new Types.ObjectId(id)] };
    } catch {
      return id;
    }
  }

  async createRate(dto: CreateRateDto): Promise<GiftCardRate> {
    // Verify category exists
    const category = await this.categoryModel.findById(dto.categoryId);
    if (!category) {
      throw new NotFoundException('Category not found');
    }

    // Validate value range
    if (dto.minValue >= dto.maxValue) {
      throw new BadRequestException('Minimum value must be less than maximum value');
    }

    const catOid = new Types.ObjectId(dto.categoryId);

    // One rate per category (Cardviro pattern). An existing ACTIVE rate must
    // be edited rather than duplicated — keeps rate lookup unambiguous and
    // the admin UI honest.
    const existingRate = await this.rateModel.findOne({
      categoryId: this.categoryIdFilter(dto.categoryId),
      status: RateStatus.ACTIVE,
    });

    if (existingRate) {
      throw new ConflictException(
        'A rate already exists for this category. Edit the existing rate instead of creating a new one.',
      );
    }

    // Explicitly cast categoryId to ObjectId to ensure correct BSON type storage
    const rate = new this.rateModel({
      ...dto,
      categoryId: catOid,
    });
    return rate.save();
  }

  /**
   * Get rates with pagination and filters
   */
  async getRates(query: RateQueryDto): Promise<PaginatedResult<GiftCardRate>> {
    const filter: any = {};

    if (query.categoryId) {
      filter.categoryId = this.categoryIdFilter(query.categoryId);
    }

    if (query.status) {
      filter.status = query.status;
    }

    const total = await this.rateModel.countDocuments(filter);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const rates = await this.rateModel
      .find(filter)
      .populate('categoryId', 'name slug cardType')
      .sort({ minValue: 1 })
      .skip(calculateSkip(page, limit))
      .limit(limit);

    return paginate(rates, total, page, limit);
  }

  /**
   * Get the applicable rate for a card value
   */
  async getApplicableRate(categoryId: string, cardValue: number): Promise<CalculatedRateResponse> {
    // Verify category exists and is active
    const category = await this.categoryModel.findOne({
      _id: categoryId,
      status: CategoryStatus.ACTIVE,
    });

    if (!category) {
      throw new NotFoundException('Category not found or inactive');
    }

    // Validate card value is within category limits
    if (cardValue < category.minValue || cardValue > category.maxValue) {
      throw new BadRequestException(
        `Card value must be between ${category.minValue} and ${category.maxValue} USD`,
      );
    }

    // One rate per category — look up purely by categoryId + ACTIVE. The
    // category itself defines the min/max range (validated above); the rate
    // row no longer needs its own range filter.
    const rate = await this.rateModel.findOne({
      categoryId: this.categoryIdFilter(categoryId),
      status: RateStatus.ACTIVE,
    });

    if (!rate) {
      throw new NotFoundException('No active rate found for this category');
    }

    const amountNgn = cardValue * rate.rate;

    return {
      categoryId,
      cardValueUsd: cardValue,
      rate: rate.rate,
      amountNgn,
      rateId: (rate as any)._id.toString(),
      notes: rate.notes || null,
    };
  }

  /**
   * Update a rate
   */
  async updateRate(id: string, dto: UpdateRateDto): Promise<GiftCardRate> {
    // Ensure categoryId is stored as ObjectId if provided
    const updateData: any = { ...dto };
    if (updateData.categoryId) {
      updateData.categoryId = new Types.ObjectId(updateData.categoryId);
    }

    const rate = await this.rateModel.findByIdAndUpdate(
      id,
      { $set: updateData },
      { new: true },
    );

    if (!rate) {
      throw new NotFoundException('Rate not found');
    }

    return rate;
  }

  /**
   * Bulk-adjust many rate rows (value-bands) in one operation.
   *
   * Lets an admin move the market across lots of categories at once instead of
   * editing each rate by hand: pick the affected rate rows, then apply one of
   *   - ADD:     oldRate + value       (value may be negative, e.g. -5)
   *   - PERCENT: oldRate * (1+value/100) (e.g. +1.2% or -8%)
   *   - SET:     value                 (force all selected to one rate)
   *
   * `dryRun` computes and returns the old->new preview WITHOUT writing, so the
   * UI can show a confirmation before the money-critical change is committed.
   * The real write runs inside a transaction so it is all-or-nothing.
   */
  async bulkAdjustRates(
    dto: BulkAdjustRatesDto,
  ): Promise<BulkAdjustRatesResponse> {
    const { mode, value, dryRun } = dto;

    if (mode === BulkRateMode.SET && value < 0) {
      throw new BadRequestException('SET value must be zero or greater');
    }

    // De-duplicate and validate the requested ids.
    const uniqueIds = Array.from(new Set(dto.rateIds));
    const objectIds = uniqueIds
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    if (objectIds.length === 0) {
      throw new BadRequestException('No valid rate IDs provided');
    }

    // Only adjust ACTIVE rates — never silently touch archived ones.
    const rates = await this.rateModel.find({
      _id: { $in: objectIds },
      status: RateStatus.ACTIVE,
    });

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const items = rates.map((r) => {
      let next: number;
      if (mode === BulkRateMode.ADD) next = r.rate + value;
      else if (mode === BulkRateMode.PERCENT) next = r.rate * (1 + value / 100);
      else next = value; // SET
      next = Math.max(0, round2(next)); // a rate can never go negative
      return {
        id: String(r._id),
        categoryId: String(r.categoryId),
        minValue: r.minValue,
        maxValue: r.maxValue,
        oldRate: r.rate,
        newRate: next,
      };
    });

    // Rows whose value actually changes (SET to the same number is a no-op).
    const changed = items.filter((it) => it.newRate !== it.oldRate);

    if (dryRun) {
      return {
        dryRun: true,
        matched: rates.length,
        modified: changed.length,
        items,
      };
    }

    if (changed.length > 0) {
      const session = await this.connection.startSession();
      try {
        await session.withTransaction(async () => {
          await this.rateModel.bulkWrite(
            changed.map((it) => ({
              updateOne: {
                filter: { _id: new Types.ObjectId(it.id) },
                update: { $set: { rate: it.newRate } },
              },
            })),
            { session, ordered: true },
          );
        });
      } finally {
        await session.endSession();
      }
      this.logger.log(
        `Bulk rate adjust: mode=${mode} value=${value} changed ${changed.length}/${rates.length} rates`,
      );
    }

    return {
      dryRun: false,
      matched: rates.length,
      modified: changed.length,
      items,
    };
  }

  /**
   * Bulk "set" — apply an explicit new rate to each listed row in one atomic
   * transaction. Powers the admin "edit many rates, Save once" flow. Only
   * ACTIVE rates are touched; unchanged rows are skipped.
   */
  async bulkSetRates(dto: BulkSetRatesDto): Promise<BulkSetRatesResponse> {
    const target = new Map<string, number>();
    for (const it of dto.items) {
      if (Types.ObjectId.isValid(it.id) && Number.isFinite(it.rate)) {
        target.set(it.id, it.rate);
      }
    }
    if (target.size === 0) {
      throw new BadRequestException('No valid rates provided');
    }

    const objectIds = Array.from(target.keys()).map(
      (id) => new Types.ObjectId(id),
    );
    const rates = await this.rateModel.find({
      _id: { $in: objectIds },
      status: RateStatus.ACTIVE,
    });

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const items = rates.map((r) => {
      const next = Math.max(0, round2(target.get(String(r._id)) ?? r.rate));
      return { id: String(r._id), oldRate: r.rate, newRate: next };
    });
    const changed = items.filter((it) => it.newRate !== it.oldRate);

    if (changed.length > 0) {
      const session = await this.connection.startSession();
      try {
        await session.withTransaction(async () => {
          await this.rateModel.bulkWrite(
            changed.map((it) => ({
              updateOne: {
                filter: { _id: new Types.ObjectId(it.id) },
                update: { $set: { rate: it.newRate } },
              },
            })),
            { session, ordered: true },
          );
        });
      } finally {
        await session.endSession();
      }
      this.logger.log(
        `Bulk set rates: changed ${changed.length}/${rates.length}`,
      );
    }

    return { matched: rates.length, modified: changed.length, items };
  }

  /**
   * Delete a rate
   */
  async deleteRate(id: string): Promise<void> {
    const rate = await this.rateModel.findByIdAndDelete(id);

    if (!rate) {
      throw new NotFoundException('Rate not found');
    }
  }

  // ============================================
  // TRADE OPERATIONS
  // ============================================

  /**
   * Submit a new trade (user action).
   *
   * Two flows:
   * - STANDARD (default): admin has already set a rate. Backend looks up the
   *   applicable rate, computes NGN payout upfront, and stores it. On admin
   *   approval the wallet is credited immediately.
   * - LOST_DIGITS: card has missing/hidden digits so there is no reliable
   *   value. Backend saves the trade with rateId=null and amountNgn=0, then
   *   waits for the admin to propose an offer via makeOffer(). The user then
   *   accepts or rejects via respondToOffer().
   */
  async submitTrade(userId: string, dto: SubmitTradeDto): Promise<GiftCardTrade> {
    const tradeType = dto.tradeType ?? TradeType.STANDARD;

    // Get category — needed for brandId + currency snapshot in both flows.
    const category = await this.categoryModel.findById(dto.categoryId);
    if (!category) {
      throw new NotFoundException('Category not found');
    }

    const reference = generateReference('GC');

    if (tradeType === TradeType.LOST_DIGITS) {
      // Receipt is mandatory for lost-digits: it's the only reliable way admin
      // can confirm the card wasn't obtained fraudulently before making an
      // offer.
      if (!dto.receiptImageUrl) {
        throw new BadRequestException(
          'A purchase receipt image is required for cards with missing or unreadable digits.',
        );
      }

      // No rate lookup, no value math. Amount will be set when the user
      // accepts the admin's offer.
      const trade = new this.tradeModel({
        userId: new Types.ObjectId(userId),
        brandId: category.brandId,
        categoryId: new Types.ObjectId(dto.categoryId),
        rateId: null,
        reference,
        tradeType,
        currency: category.currency,
        cardValueUsd: 0,
        rateApplied: 0,
        amountNgn: 0,
        cardCode: dto.cardCode || null,
        cardPin: dto.cardPin || null,
        proofImages: dto.proofImages,
        receiptImageUrl: dto.receiptImageUrl,
        userNotes: dto.userNotes || null,
        status: TradeStatus.PENDING,
      });

      const savedTrade = await trade.save();
      this.logger.log(
        `Lost-digits trade submitted: ${reference} | User: ${userId} — awaiting admin offer`,
      );

      // Fire-and-forget admin email alert
      this.userModel
        .findById(userId)
        .select('email fullName phone')
        .lean()
        .then((user) =>
          this.notifyAdminsOfEvent(
            `[Zinkite] New lost-digits trade needs an offer — ${reference}`,
            'New lost-digits trade submitted',
            [
              { label: 'User', value: `${user?.fullName || '—'} (${user?.email || '—'})` },
              { label: 'Phone', value: user?.phone || '—' },
              { label: 'Brand', value: category.name || '—' },
              { label: 'Currency', value: category.currency || '—' },
              { label: 'Card code', value: dto.cardCode || '—' },
              { label: 'Card PIN', value: dto.cardPin || '—' },
              { label: 'Receipt image', value: dto.receiptImageUrl || '—' },
              { label: 'User note', value: dto.userNotes || '—' },
              { label: 'Submitted', value: new Date().toLocaleString('en-NG') },
            ],
            {
              description:
                'A user has submitted a card with missing/unreadable digits. Review the images and propose a payout offer.',
              reference,
            },
          ),
        );

      return savedTrade;
    }

    // STANDARD flow — value must be provided; backend applies rate.
    if (!dto.cardValueUsd || dto.cardValueUsd <= 0) {
      throw new BadRequestException(
        'cardValueUsd is required for STANDARD trades',
      );
    }

    const rateInfo = await this.getApplicableRate(dto.categoryId, dto.cardValueUsd);
    const amountNgnKobo = toKobo(rateInfo.amountNgn);

    const trade = new this.tradeModel({
      userId: new Types.ObjectId(userId),
      brandId: category.brandId,
      categoryId: new Types.ObjectId(dto.categoryId),
      rateId: new Types.ObjectId(rateInfo.rateId),
      reference,
      tradeType: TradeType.STANDARD,
      cardValueUsd: dto.cardValueUsd,
      currency: category.currency,
      rateApplied: rateInfo.rate,
      amountNgn: amountNgnKobo,
      cardCode: dto.cardCode || null,
      cardPin: dto.cardPin || null,
      proofImages: dto.proofImages,
      userNotes: dto.userNotes || null,
      status: TradeStatus.PENDING,
    });

    const savedTrade = await trade.save();

    this.logger.log(
      `Trade submitted: ${reference} | User: ${userId} | Amount: NGN ${rateInfo.amountNgn}`,
    );

    // Fire-and-forget admin email alert
    this.userModel
      .findById(userId)
      .select('email fullName phone')
      .lean()
      .then((user) =>
        this.notifyAdminsOfEvent(
          `[Zinkite] New gift card trade — ${reference}`,
          'New gift card trade submitted',
          [
            { label: 'User', value: `${user?.fullName || '—'} (${user?.email || '—'})` },
            { label: 'Phone', value: user?.phone || '—' },
            { label: 'Brand', value: category.name || '—' },
            { label: 'Card value', value: `${category.currency || '$'}${dto.cardValueUsd}` },
            { label: 'Rate applied', value: `₦${rateInfo.rate.toLocaleString('en-NG')}` },
            { label: 'Payout', value: `₦${rateInfo.amountNgn.toLocaleString('en-NG')}` },
            { label: 'Submitted', value: new Date().toLocaleString('en-NG') },
          ],
          {
            description:
              'A user has submitted a gift card trade for review. Approve to credit their wallet, or reject with a reason.',
            reference,
          },
        ),
      );

    return savedTrade;
  }

  /**
   * Admin proposes a payout for a LOST_DIGITS trade.
   *
   * Rules:
   * - Trade must exist, be LOST_DIGITS, and be in PENDING status.
   * - offerAmount is in kobo, must be > 0.
   * - Sets offerAmount/Note/MadeAt, moves status to PROCESSING (awaiting user
   *   response). The wallet is NOT credited yet — that happens when the user
   *   accepts via respondToOffer().
   * - One-shot: once an offer exists on a trade you cannot "re-offer"; you'd
   *   need to reject and have the user resubmit. Update-in-place is allowed
   *   only while the user hasn't responded.
   */
  async makeOffer(
    tradeId: string,
    adminId: string,
    dto: MakeOfferDto,
  ): Promise<GiftCardTrade> {
    const trade = await this.tradeModel.findById(tradeId);

    if (!trade) {
      throw new NotFoundException('Trade not found');
    }
    if (trade.tradeType !== TradeType.LOST_DIGITS) {
      throw new BadRequestException(
        'Offers can only be made on LOST_DIGITS trades',
      );
    }
    if (trade.offerRespondedAt) {
      throw new BadRequestException(
        'This trade has already been responded to by the user',
      );
    }
    if (
      trade.status !== TradeStatus.PENDING &&
      trade.status !== TradeStatus.PROCESSING
    ) {
      throw new BadRequestException(
        `Cannot make an offer on a ${trade.status} trade`,
      );
    }

    trade.offerAmount = dto.offerAmount;
    trade.offerNote = dto.offerNote || null;
    trade.offerMadeAt = new Date();
    trade.status = TradeStatus.PROCESSING;
    trade.reviewedBy = new Types.ObjectId(adminId);

    const saved = await trade.save();

    this.logger.log(
      `Offer made on trade ${saved.reference}: ₦${toNaira(dto.offerAmount)} by admin ${adminId}`,
    );

    // TODO: send push/email notification to user when notification infra is wired.

    return saved;
  }

  /**
   * User accepts or rejects the admin's LOST_DIGITS offer.
   *
   * - accept=true: credit the wallet with offerAmount, mark trade APPROVED,
   *   populate amountNgn from offerAmount so downstream queries treat this
   *   trade like any settled trade.
   * - accept=false: mark trade CANCELLED. Nothing is credited.
   *
   * Runs inside a transaction so the wallet credit and trade update commit or
   * roll back together — mirrors the reviewTrade approval path.
   */
  async respondToOffer(
    tradeId: string,
    userId: string,
    dto: RespondToOfferDto,
  ): Promise<GiftCardTrade> {
    const session = await this.connection.startSession();
    session.startTransaction();

    try {
      const trade = await this.tradeModel
        .findOne({
          _id: tradeId,
          userId: new Types.ObjectId(userId),
        })
        .session(session);

      if (!trade) {
        throw new NotFoundException('Trade not found');
      }
      if (trade.tradeType !== TradeType.LOST_DIGITS) {
        throw new BadRequestException(
          'Only LOST_DIGITS trades have offers to respond to',
        );
      }
      if (!trade.offerAmount || !trade.offerMadeAt) {
        throw new BadRequestException(
          'No offer has been made on this trade yet',
        );
      }
      if (trade.offerRespondedAt) {
        throw new BadRequestException('This offer has already been responded to');
      }

      trade.offerRespondedAt = new Date();

      if (dto.accept) {
        trade.amountNgn = trade.offerAmount;
        trade.status = TradeStatus.APPROVED;

        const walletTransaction = await this.walletService.creditWallet({
          userId: trade.userId.toString(),
          amount: trade.offerAmount,
          category: TransactionCategory.GIFTCARD,
          source: TransactionSource.GIFTCARD_TRADE,
          reference: trade.reference,
          narration: `Gift card trade (lost digits) accepted: ${trade.reference}`,
          meta: {
            tradeId: trade._id,
            brandId: trade.brandId,
            categoryId: trade.categoryId,
            tradeType: TradeType.LOST_DIGITS,
            offerAmount: trade.offerAmount,
          },
          session,
        });

        trade.walletTransactionId = (walletTransaction as any)._id;

        this.logger.log(
          `Lost-digits offer accepted: ${trade.reference} | Credited: NGN ${toNaira(trade.offerAmount)}`,
        );
      } else {
        trade.status = TradeStatus.CANCELLED;
        this.logger.log(
          `Lost-digits offer rejected by user: ${trade.reference}`,
        );
      }

      await trade.save({ session });
      await session.commitTransaction();

      if (dto.accept) {
        await this.walletService
          .checkReferralQualification(
            userId,
            trade.offerAmount || 0,
            trade.walletTransactionId as Types.ObjectId,
          )
          .catch((err: any) =>
            this.logger.warn(`Referral qualification failed: ${err.message}`),
          );
      }

      const populated = await this.tradeModel
        .findById(trade._id)
        .populate('brandId', 'name slug logoUrl')
        .populate('categoryId', 'name slug cardType');

      // Fire user push notification + admin email alert
      // (post-commit, fire-and-forget so failures never roll back the trade)
      const finalTrade = populated || trade;
      const amountKobo = trade.offerAmount || 0;
      const amountNaira = amountKobo / 100;
      const tradeIdStr = trade._id.toString();
      const reference = trade.reference;

      if (dto.accept) {
        this.notificationsService
          .sendToUser(
            userId,
            'Offer Accepted — Wallet Credited',
            `Your wallet has been credited with ₦${amountNaira.toLocaleString('en-NG')} for gift card trade ${reference}.`,
            {
              type: 'trade_approved',
              tradeId: tradeIdStr,
              reference,
            },
            'TRADE' as any,
            'trade_approved',
          )
          .catch((err) =>
            this.logger.error(`Trade acceptance push failed: ${err.message}`),
          );
      } else {
        this.notificationsService
          .sendToUser(
            userId,
            'Offer Declined',
            `You declined the offer of ₦${amountNaira.toLocaleString('en-NG')} on gift card trade ${reference}. The trade has been closed.`,
            {
              type: 'trade_rejected',
              tradeId: tradeIdStr,
              reference,
            },
            'TRADE' as any,
            'trade_rejected',
          )
          .catch((err) =>
            this.logger.error(`Trade rejection push failed: ${err.message}`),
          );
      }

      // Admin email alert — every address in admin_notification_emails hears
      // about the accept/decline decision.
      const user = await this.userModel
        .findById(userId)
        .select('email fullName phone')
        .lean();

      const brand = (finalTrade as any).brandId as any;
      const brandName =
        (brand && typeof brand === 'object' && (brand.name || brand.slug)) ||
        '—';

      const subject = dto.accept
        ? `[Zinkite] User accepted lost-digits offer — ${reference}`
        : `[Zinkite] User declined lost-digits offer — ${reference}`;
      const title = dto.accept
        ? 'Lost-digits offer accepted'
        : 'Lost-digits offer declined';
      const description = dto.accept
        ? `The user accepted the offer of ₦${amountNaira.toLocaleString('en-NG')}. Their wallet has been credited automatically.`
        : `The user declined the offer of ₦${amountNaira.toLocaleString('en-NG')}. The trade has been cancelled — no wallet touch.`;

      this.notifyAdminsOfEvent(
        subject,
        title,
        [
          {
            label: 'User',
            value: `${user?.fullName || '—'} (${user?.email || '—'})`,
          },
          { label: 'Phone', value: user?.phone || '—' },
          { label: 'Brand', value: brandName },
          {
            label: 'Offer amount',
            value: `₦${amountNaira.toLocaleString('en-NG')}`,
          },
          {
            label: 'Decision',
            value: dto.accept ? 'Accepted' : 'Declined',
          },
          {
            label: 'When',
            value: new Date().toLocaleString('en-NG'),
          },
        ],
        {
          description,
          reference,
        },
      );

      return finalTrade;
    } catch (error) {
      await session.abortTransaction();
      this.logger.error(
        `Lost-digits offer response failed: ${error.message}`,
        error.stack,
      );
      throw error;
    } finally {
      session.endSession();
    }
  }

  /**
   * Get user's trades (paginated)
   */
  async getUserTrades(
    userId: string,
    query: TradeQueryDto,
  ): Promise<PaginatedResult<GiftCardTrade>> {
    const filter: any = { userId: new Types.ObjectId(userId) };

    if (query.status) {
      filter.status = query.status;
    }

    if (query.brandId) {
      filter.brandId = new Types.ObjectId(query.brandId);
    }

    if (query.categoryId) {
      filter.categoryId = new Types.ObjectId(query.categoryId);
    }

    const total = await this.tradeModel.countDocuments(filter);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const trades = await this.tradeModel
      .find(filter)
      .populate('brandId', 'name slug logoUrl')
      .populate('categoryId', 'name slug cardType')
      .sort({ createdAt: -1 })
      .skip(calculateSkip(page, limit))
      .limit(limit);

    return paginate(trades, total, page, limit);
  }

  /**
   * Get all trades (admin - paginated)
   */
  async getAllTrades(query: TradeQueryDto): Promise<PaginatedResult<GiftCardTrade>> {
    const filter: any = {};

    if (query.status) {
      filter.status = query.status;
    }

    if (query.tradeType) {
      filter.tradeType = query.tradeType;
    }

    if (query.brandId) {
      filter.brandId = new Types.ObjectId(query.brandId);
    }

    if (query.categoryId) {
      filter.categoryId = new Types.ObjectId(query.categoryId);
    }

    if (query.userId) {
      filter.userId = new Types.ObjectId(query.userId);
    }

    if (query.search) {
      // Reference-ID (and card code) search across the WHOLE collection.
      // A plain case-insensitive regex needs no text index — the previous
      // `$text` clause inside `$or` required one and broke the entire query
      // when absent, so reference search returned nothing.
      const term = query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { reference: { $regex: term, $options: 'i' } },
        { cardCode: { $regex: term, $options: 'i' } },
      ];
    }

    const total = await this.tradeModel.countDocuments(filter);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const trades = await this.tradeModel
      .find(filter)
      .populate('userId', 'email phone fullName')
      .populate('brandId', 'name slug logoUrl')
      .populate('categoryId', 'name slug cardType')
      .sort({ createdAt: -1 })
      .skip(calculateSkip(page, limit))
      .limit(limit);

    return paginate(trades, total, page, limit);
  }

  /**
   * Get a single trade by ID
   */
  async getTradeById(id: string, userId?: string): Promise<GiftCardTrade> {
    const filter: any = { _id: id };

    // If userId provided, ensure user owns the trade
    if (userId) {
      filter.userId = new Types.ObjectId(userId);
    }

    const trade = await this.tradeModel
      .findOne(filter)
      .populate('userId', 'email phone fullName')
      .populate('brandId', 'name slug logoUrl')
      .populate('categoryId', 'name slug cardType')
      .populate('reviewedBy', 'email fullName');

    if (!trade) {
      throw new NotFoundException('Trade not found');
    }

    return trade;
  }

  /**
   * Review and process a trade (admin action)
   */
  async reviewTrade(
    tradeId: string,
    adminId: string,
    dto: ReviewTradeDto,
  ): Promise<GiftCardTrade> {
    const session = await this.connection.startSession();
    session.startTransaction();

    try {
      // Get the trade
      const trade = await this.tradeModel.findById(tradeId).session(session);

      if (!trade) {
        throw new NotFoundException('Trade not found');
      }

      // Standard complete-card trades may be decided immediately while
      // pending, or optionally moved to processing first. Missing-digit
      // trades keep their separate processing -> offer workflow.
      if (trade.status === TradeStatus.PENDING) {
        if (
          trade.tradeType === TradeType.LOST_DIGITS &&
          dto.status !== TradeStatus.PROCESSING
        ) {
          throw new BadRequestException(
            'Missing-digit trades must be moved to processing before an offer or rejection',
          );
        }
      } else if (trade.status === TradeStatus.PROCESSING) {
        if (dto.status === TradeStatus.PROCESSING) {
          throw new BadRequestException('Trade is already processing');
        }
        if (
          trade.tradeType === TradeType.LOST_DIGITS &&
          dto.status === TradeStatus.APPROVED
        ) {
          throw new BadRequestException(
            'Missing-digit trades are approved only when the user accepts the admin offer',
          );
        }
      } else {
        throw new BadRequestException('Trade has already been reviewed');
      }

      // Validate rejection has reason
      if (dto.status === TradeStatus.REJECTED && !dto.rejectionReason) {
        throw new BadRequestException('Rejection reason is required');
      }

      // Update trade status
      trade.status = dto.status;
      if (dto.adminNotes !== undefined) {
        trade.adminNotes = dto.adminNotes || null;
      }

      // PROCESSING is an intermediate state — don't set reviewedBy/reviewedAt
      if (dto.status === TradeStatus.PROCESSING) {
        this.logger.log(`Trade marked as processing: ${trade.reference}`);

        await trade.save({ session });
        await session.commitTransaction();

        const populated = await this.tradeModel
          .findById(trade._id)
          .populate('userId', 'email phone fullName')
          .populate('brandId', 'name slug logoUrl')
          .populate('categoryId', 'name slug cardType');

        return populated || trade;
      }

      // Final review — set reviewer info
      trade.rejectionReason = dto.rejectionReason || null;
      trade.reviewedBy = new Types.ObjectId(adminId);
      trade.reviewedAt = new Date();

      // If approved, credit the wallet
      if (dto.status === TradeStatus.APPROVED) {
        const amountToCredit = dto.adjustedAmountNgn ?? trade.amountNgn;

        // Credit user's wallet
        const walletTransaction = await this.walletService.creditWallet({
          userId: trade.userId.toString(),
          amount: amountToCredit,
          category: TransactionCategory.GIFTCARD,
          source: TransactionSource.GIFTCARD_TRADE,
          reference: trade.reference,
          narration: `Gift card trade approved: ${trade.reference}`,
          meta: {
            tradeId: trade._id,
            brandId: trade.brandId,
            categoryId: trade.categoryId,
            cardValueUsd: trade.cardValueUsd,
            rateApplied: trade.rateApplied,
            originalAmountNgn: trade.amountNgn,
            adjustedAmountNgn: dto.adjustedAmountNgn,
          },
          session,
        });

        trade.walletTransactionId = (walletTransaction as any)._id;

        // Update amount if adjusted
        if (dto.adjustedAmountNgn !== undefined) {
          trade.amountNgn = dto.adjustedAmountNgn;
        }

        this.logger.log(
          `Trade approved: ${trade.reference} | Credited: NGN ${toNaira(amountToCredit)}`,
        );
      } else {
        this.logger.log(
          `Trade rejected: ${trade.reference} | Reason: ${dto.rejectionReason}`,
        );
      }

      await trade.save({ session });
      await session.commitTransaction();

      if (dto.status === TradeStatus.APPROVED) {
        await this.walletService
          .checkReferralQualification(
            trade.userId.toString(),
            trade.amountNgn,
            trade.walletTransactionId as Types.ObjectId,
          )
          .catch((err: any) =>
            this.logger.warn(`Referral qualification failed: ${err.message}`),
          );
      }

      // Re-populate after save so the response has full objects
      const populated = await this.tradeModel
        .findById(trade._id)
        .populate('userId', 'email phone fullName')
        .populate('brandId', 'name slug logoUrl')
        .populate('categoryId', 'name slug cardType')
        .populate('reviewedBy', 'email fullName');

      return populated || trade;
    } catch (error) {
      await session.abortTransaction();
      this.logger.error(`Trade review failed: ${error.message}`, error.stack);
      throw error;
    } finally {
      session.endSession();
    }
  }

  /**
   * Cancel a trade (user action - only for PENDING trades)
   */
  async cancelTrade(tradeId: string, userId: string): Promise<GiftCardTrade> {
    const trade = await this.tradeModel.findOne({
      _id: tradeId,
      userId: new Types.ObjectId(userId),
    });

    if (!trade) {
      throw new NotFoundException('Trade not found');
    }

    if (trade.status !== TradeStatus.PENDING) {
      throw new BadRequestException('Only pending trades can be cancelled');
    }

    trade.status = TradeStatus.CANCELLED;
    await trade.save();

    this.logger.log(`Trade cancelled by user: ${trade.reference}`);

    return trade;
  }

  /**
   * Get trade statistics (admin)
   */
  async getTradeStats(): Promise<any> {
    const stats = await this.tradeModel.aggregate([
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          totalAmountNgn: { $sum: '$amountNgn' },
        },
      },
    ]);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const todayStats = await this.tradeModel.aggregate([
      { $match: { createdAt: { $gte: today } } },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          totalAmountNgn: { $sum: '$amountNgn' },
        },
      },
    ]);

    return {
      overall: stats,
      today: todayStats,
    };
  }
}
