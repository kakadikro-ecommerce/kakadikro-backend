import Cart from "../cart/cart.model.js";
import Order from "../order/order.model.js";
import Product from "../product/product.model.js";
import Payment from "../payment/payment.model.js";
import {
  badRequest,
  ensureFound,
  ensureValidObjectId,
  forbidden,
} from "../../shared/errors/http-error.js";
import { extractImageKey, isFullUrl } from "../../shared/utils/image.js";
import { getPresignedGetUrls } from "../../shared/upload/presign.js";
import {
  buildOrderItem,
  calculateTotals,
  findVariantByWeight,
  normalizeOrderImages,
  rethrowOrderServiceError,
} from "../order/order.helpers.js";
import { getRazorpayInstance } from "../payment/payment.helpers.js";
import { generateGuestToken, hashGuestToken, isGuestToken } from "./guest-token.js";
import { normalizeCheckoutEmail } from "./claim-guest-checkout.js";

const CLIENT_PRICE_FIELDS = [
  "unitPrice",
  "totalAmount",
  "shippingAmount",
  "taxAmount",
  "discountAmount",
  "amount",
  "items",
  "lineItems",
];

export const rejectClientPricing = (payload = {}) => {
  const present = CLIENT_PRICE_FIELDS.filter((field) => payload[field] !== undefined);
  if (present.length > 0) {
    throw badRequest("Checkout prices and items must be calculated by the server");
  }
};

const lineFingerprint = (items = []) =>
  items
    .map((item) => {
      const productId = String(item.product?._id || item.product || "");
      const weight = String(item.weight || "");
      const quantity = Number(item.quantity || 0);
      return `${productId}:${weight}:${quantity}`;
    })
    .filter((entry) => !entry.startsWith(":"))
    .sort()
    .join("|");

const actorOwnsOrder = (actor, order) => {
  const sameGuest =
    !actor.userId &&
    order.guestTokenHash &&
    order.guestTokenHash === actor.guestTokenHash;
  const sameUser =
    Boolean(actor.userId) &&
    order.user &&
    order.user.toString() === actor.userId;

  return Boolean(sameGuest || sameUser);
};

const releaseIdempotencyKey = async (orderId) => {
  await Order.updateOne(
    { _id: orderId },
    {
      $unset: { idempotencyKey: 1 },
      $set: {
        orderStatus: "cancelled",
        isActive: false,
      },
    }
  );
};

const buildLineItems = async (orderItems, productsById) => {
  const imageKeys = orderItems.map((item) => {
    const product = productsById.get(String(item.product));
    return extractImageKey(item.productImage || product?.images?.[0]?.url || "");
  });
  const keysToSign = imageKeys.filter((key) => key && !isFullUrl(key));
  const urlMap = await getPresignedGetUrls(keysToSign);

  return orderItems.map((item, index) => {
    const product = productsById.get(String(item.product));
    const pricePaise = Math.round(Number(item.unitPrice) * 100);
    const imageKey = imageKeys[index];
    const imageUrl = imageKey
      ? isFullUrl(imageKey)
        ? imageKey
        : urlMap.get(imageKey) || ""
      : "";

    // Razorpay Magic Checkout rejects oversized signed URLs; only send short ones.
    const safeImageUrl =
      imageUrl && imageUrl.length <= 500 ? imageUrl : "";

    return {
      sku: String(item.product),
      variant_id: String(item.weight || item.product),
      price: pricePaise,
      offer_price: pricePaise,
      quantity: item.quantity,
      name: item.name,
      description: String(product?.shortDescription || product?.description || item.name).slice(0, 255),
      ...(safeImageUrl ? { image_url: safeImageUrl } : {}),
    };
  });
};

const loadCart = async (actor) => {
  const filter = actor.userId
    ? { user: actor.userId }
    : { guestTokenHash: actor.guestTokenHash };

  return Cart.findOne(filter).select("+guestTokenHash");
};

const loadOrderByIdempotencyKey = async (idempotencyKey) => {
  if (!idempotencyKey) {
    return null;
  }

  return Order.findOne({ idempotencyKey }).select(
    "+guestAccessTokenHash +guestTokenHash +idempotencyKey"
  );
};

const resumeCheckoutForOrder = async (order, guestOrderToken = "") => {
  if (
    !order ||
    !order.isActive ||
    order.paymentStatus === "paid" ||
    order.paymentStatus === "refunded" ||
    order.orderStatus === "cancelled"
  ) {
    return null;
  }

  const payment = await Payment.findOne({ orderId: order._id }).select("+guestTokenHash");
  if (!payment?.razorpayOrderId) {
    return null;
  }

  return checkoutResponse({
    order,
    payment,
    guestOrderToken,
  });
};

const checkoutResponse = async ({ order, payment, guestOrderToken }) => {
  const normalized = await normalizeOrderImages(order.toObject ? order.toObject() : order);

  return {
    order: normalized,
    ...(guestOrderToken ? { guestOrderToken } : {}),
    razorpay: {
      key: process.env.RAZORPAY_KEY_ID,
      orderId: payment.razorpayOrderId,
      amount: Math.round(Number(order.subtotalAmount) * 100),
      currency: "INR",
    },
    checkout: {
      oneClickCheckout: true,
      script: "https://checkout.razorpay.com/v1/magic-checkout.js",
      name: process.env.CHECKOUT_BUSINESS_NAME || "Kaka Dikro",
      showCoupons: false,
    },
  };
};

const createMagicCheckoutOrder = async (actor, payload, key, cart) => {
  const productIds = cart.items.map((item) => item.product);
  const products = await Product.find({ _id: { $in: productIds }, isActive: true });
  const productMap = new Map(products.map((product) => [product.id, product]));

  const orderItems = cart.items.map((item) => {
    const productId = item.product.toString();
    const product = ensureFound(productMap.get(productId), `Product not found for id ${productId}`);
    const variant = findVariantByWeight(product, item.weight);

    if (!variant) {
      throw badRequest(
        `Variant '${item.weight}' is not available for product '${product.name}'`
      );
    }

    if (variant.stock < item.quantity) {
      throw badRequest(
        `Insufficient stock for '${product.name}' (${item.weight}). Available stock is ${variant.stock}.`
      );
    }

    return buildOrderItem(product, variant, item.quantity);
  });

  const totals = calculateTotals(orderItems, {
    shippingAmount: 0,
    taxAmount: 0,
    discountAmount: 0,
  });

  const guestOrderToken = actor.userId ? "" : generateGuestToken();
  const customer = payload.customer || {};
  const order = await Order.create({
    ...(actor.userId ? { user: actor.userId } : {}),
    isGuest: !actor.userId,
    guestContact: {
      name: customer.name || "",
      email: normalizeCheckoutEmail(customer.email),
      phone: "",
    },
    phoneVerified: false,
    ...(actor.guestTokenHash ? { guestTokenHash: actor.guestTokenHash } : {}),
    ...(guestOrderToken ? { guestAccessTokenHash: hashGuestToken(guestOrderToken) } : {}),
    ...(key ? { idempotencyKey: key } : {}),
    items: orderItems,
    shippingAddress: {
      fullName: customer.name || "",
      phone: "",
      country: "India",
    },
    // Placeholder until Razorpay confirms the real method (card / upi / cod).
    paymentMethod: "card",
    paymentStatus: "pending",
    orderStatus: "pending",
    ...totals,
  });

  const amountInPaise = Math.round(totals.subtotalAmount * 100);
  if (!Number.isInteger(amountInPaise) || amountInPaise <= 0) {
    await Order.deleteOne({ _id: order._id });
    throw badRequest("Order amount is invalid for payment");
  }

  let paymentOrder;
  let payment;

  try {
    const razorpay = getRazorpayInstance();
    paymentOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency: "INR",
      receipt: String(order._id).slice(0, 40),
      line_items_total: amountInPaise,
      line_items: await buildLineItems(orderItems, productMap),
      notes: {
        orderId: order._id.toString(),
        checkout: "magic",
        guest: actor.userId ? "false" : "true",
      },
    });

    payment = await Payment.create({
      orderId: order._id,
      ...(actor.userId ? { userId: actor.userId } : {}),
      ...(actor.guestTokenHash ? { guestTokenHash: actor.guestTokenHash } : {}),
      razorpayOrderId: paymentOrder.id,
      amount: totals.subtotalAmount,
      status: "pending",
    });
  } catch (error) {
    await Payment.deleteOne({ orderId: order._id });
    await Order.deleteOne({ _id: order._id });
    throw error;
  }

  return checkoutResponse({ order, payment, guestOrderToken });
};

export const startMagicCheckout = async (actor, payload = {}, idempotencyKey = "") => {
  const key = String(idempotencyKey || "").trim();

  try {
    rejectClientPricing(payload);
    if (key && !/^[A-Za-z0-9_-]{8,80}$/.test(key)) {
      throw badRequest("Idempotency key is invalid");
    }

    if (actor?.userId) {
      ensureValidObjectId(actor.userId, "user");
    } else if (!actor?.guestTokenHash) {
      throw forbidden("A cart session is required for checkout");
    }

    const cart = ensureFound(await loadCart(actor), "Cart not found");
    if (!Array.isArray(cart.items) || cart.items.length === 0) {
      throw badRequest("Cart is empty");
    }

    const cartFp = lineFingerprint(cart.items);

    if (key) {
      const existing = await loadOrderByIdempotencyKey(key);

      if (existing) {
        const owned = actorOwnsOrder(actor, existing);
        const sameCart = lineFingerprint(existing.items) === cartFp;
        const resumable =
          owned &&
          sameCart &&
          existing.isActive &&
          existing.paymentStatus === "pending" &&
          existing.orderStatus !== "cancelled";

        if (resumable) {
          const resumed = await resumeCheckoutForOrder(existing, "");
          if (resumed) {
            return resumed;
          }
        }

        // Cart changed, checkout abandoned, or key belongs to another session —
        // free the unique key so a fresh Razorpay order can be created.
        await releaseIdempotencyKey(existing._id);
      }
    }

    return await createMagicCheckoutOrder(actor, payload, key, cart);
  } catch (error) {
    if (error?.code === 11000 && key) {
      const conflicting = await loadOrderByIdempotencyKey(key);
      if (conflicting) {
        const cart = await loadCart(actor);
        const sameCart =
          cart?.items?.length &&
          lineFingerprint(cart.items) === lineFingerprint(conflicting.items);

        if (actorOwnsOrder(actor, conflicting) && sameCart) {
          const resumed = await resumeCheckoutForOrder(conflicting, "");
          if (resumed) {
            return resumed;
          }
        }

        await releaseIdempotencyKey(conflicting._id);

        if (cart?.items?.length) {
          return createMagicCheckoutOrder(actor, payload, key, cart);
        }
      }
    }

    rethrowOrderServiceError(error, "Failed to start checkout");
  }
};

export const readIdempotencyKey = (req) =>
  String(req.get("idempotency-key") || req.get("Idempotency-Key") || "").trim();

export const readGuestOrderToken = (req) => {
  const token = String(req.get("x-guest-order-token") || "").trim();
  if (!token || !isGuestToken(token)) {
    return "";
  }

  return token;
};
