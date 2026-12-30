import Order from "./order.model.js";
import User from "../user/user.model.js";
import Product from "../product/product.model.js";
import Cart from "../cart/cart.model.js";
import Payment from "../payment/payment.model.js";
import { buildOrderLabelHtml } from "./order-label.template.js";
import { launchLabelBrowser } from "./order-label.browser.js";
import {
  ensureFound,
  ensureValidObjectId,
  badRequest,
  forbidden,
} from "../../shared/errors/http-error.js";
import {
  buildPaginationMeta,
  normalizePagination,
} from "../../shared/utils/pagination.js";
import {
  attachOrderRelations,
  buildOrderItem,
  calculateTotals,
  ensureOrderAccess,
  findVariantByWeight,
  normalizeOrderImages,
  rethrowOrderServiceError,
  rollbackInventory,
} from "./order.helpers.js";
import {
  getRazorpayInstance,
  isOnlineOrderPayment,
  rethrowPaymentServiceError,
} from "../payment/payment.helpers.js";
import { recordCodPaymentReceived } from "../payment/payment.service.js";
import { hashGuestToken, isGuestToken } from "../checkout/guest-token.js";
import { getShippingConfig, isServiceablePincode } from "../checkout/shipping-info.js";

const STATUS_FLOW = {
  pending: ["confirmed"],
  confirmed: ["dispatched"],
  dispatched: ["delivered"],
  delivered: [],
};

const buildOrderLookupFilter = (orderId) => {
  const value = String(orderId || "").trim();
  if (!value) {
    return null;
  }

  ensureValidObjectId(value, "order");
  return { _id: value, isActive: true };
};

const restoreAtomicInventory = async (adjustments = []) => {
  for (const adj of adjustments) {
    await Product.updateOne(
      { _id: adj.productId, variants: { $elemMatch: adj.variantMatch } },
      { $inc: { "variants.$.stock": adj.quantity } }
    );
  }
};

const reserveAtomicInventory = async (items = []) => {
  const adjustments = [];

  try {
    for (const item of items) {
      const variantMatch = {
        ...(item.variantName ? { name: item.variantName } : { weight: item.weight }),
        stock: { $gte: item.quantity },
      };

      const updated = await Product.findOneAndUpdate(
        {
          _id: item.product,
          isActive: true,
          variants: { $elemMatch: variantMatch },
        },
        { $inc: { "variants.$.stock": -item.quantity } },
        { new: true }
      );

      if (!updated) {
        throw badRequest(
          `Insufficient stock for '${item.name}' (${item.weight}).`
        );
      }

      adjustments.push({
        productId: item.product,
        variantMatch: item.variantName ? { name: item.variantName } : { weight: item.weight },
        quantity: item.quantity,
      });
    }

    return adjustments;
  } catch (error) {
    await restoreAtomicInventory(adjustments);
    throw error;
  }
};

export const createOrder = async (userId, payload) => {
  let inventoryAdjustments = [];
  try {
    ensureValidObjectId(userId, "user");

    const user = await User.findById(userId).select("name email");

    const cart = ensureFound(
      await Cart.findOne({ user: userId }).populate(
        "items.product",
        "name slug images variants isActive"
      ),
      "Cart not found"
    );

    if (!Array.isArray(cart.items) || cart.items.length === 0) {
      throw badRequest("Cart is empty");
    }

    const paymentMethod = payload.paymentMethod || "cod";

    const productIds = cart.items.map((item) => {
      const productId = item.product?._id || item.product;
      ensureValidObjectId(productId, "product");
      return productId;
    });

    const products = await Product.find({
      _id: { $in: productIds },
      isActive: true,
    });

    const productMap = new Map(products.map((product) => [product.id, product]));

    const reservationItems = [];
    const orderItems = cart.items.map((item) => {
      const productId = item.product?._id
        ? item.product._id.toString()
        : item.product.toString();
      const product = ensureFound(
        productMap.get(productId),
        `Product not found for id ${productId}`
      );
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

      const orderItem = buildOrderItem(product, variant, item.quantity);
      reservationItems.push({
        product: product._id,
        name: product.name,
        weight: orderItem.weight,
        variantName: variant.name || "",
        quantity: item.quantity,
      });

      return orderItem;
    });

    const shippingConfig = getShippingConfig();
    const destinationCountry = payload.shippingAddress?.country || "India";
    if (
      !isServiceablePincode(
        payload.shippingAddress?.postalCode,
        destinationCountry,
        shippingConfig
      )
    ) {
      throw badRequest("Delivery is not available for this address");
    }

    const totals = calculateTotals(orderItems, {
      shippingAmount: shippingConfig.feePaise / 100,
      taxAmount: 0,
      discountAmount: 0,
    });

    const shippingAddress = {
      ...payload.shippingAddress,
      fullName: user?.name || payload.shippingAddress.fullName,
    };

    inventoryAdjustments = await reserveAtomicInventory(reservationItems);

    const createdOrder = await Order.create({
      user: userId,
      items: orderItems,
      shippingAddress,
      paymentMethod,
      ...totals,
    });

    // Snapshot is stored on the order — clear cart for both COD and online
    // so checkout totals cannot diverge from the order being paid.
    cart.items = [];
    await cart.save();

    return await normalizeOrderImages(
      await attachOrderRelations(Order.findById(createdOrder._id))
    );
  } catch (error) {
    if (inventoryAdjustments.length > 0) {
      await restoreAtomicInventory(inventoryAdjustments);
    }
    rethrowOrderServiceError(error, "Failed to create order");
  }
};

export const getMyOrders = async (userId, query = {}) => {
  try {
    ensureValidObjectId(userId, "user");

    const { page, limit, skip } = normalizePagination(query);
    const filter = { user: userId, isActive: true };

    const [orders, total] = await Promise.all([
      attachOrderRelations(
        Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit)
      ),
      Order.countDocuments(filter),
    ]);

    return {
      pagination: buildPaginationMeta({ total, page, limit }),
      orders: await Promise.all(
        orders.map((order) =>
          normalizeOrderImages(order.toObject ? order.toObject() : order)
        )
      ),
    };
  } catch (error) {
    rethrowOrderServiceError(error, "Failed to fetch user orders");
  }
};

const toPlainOrder = (order) =>
  order?.toObject ? order.toObject() : order;

const attachPaymentSummaries = async (orders) => {
  const list = (Array.isArray(orders) ? orders : [orders]).map(toPlainOrder);
  const orderIds = list.map((order) => order?._id).filter(Boolean);

  if (orderIds.length === 0) {
    return Array.isArray(orders) ? list : list[0] || null;
  }

  const payments = await Payment.find({ orderId: { $in: orderIds } })
    .select(
      "orderId status amount razorpayOrderId razorpayPaymentId refund createdAt"
    )
    .sort({ createdAt: -1 })
    .lean();

  const paymentByOrderId = new Map();

  for (const payment of payments) {
    const key = String(payment.orderId);
    if (!paymentByOrderId.has(key)) {
      paymentByOrderId.set(key, payment);
    }
  }

  const withPayments = list.map((order) => {
    const payment = paymentByOrderId.get(String(order._id));

    return {
      ...order,
      payment: payment
        ? {
            status: payment.status,
            amount: payment.amount,
            razorpayOrderId: payment.razorpayOrderId || "",
            razorpayPaymentId: payment.razorpayPaymentId || "",
            refundStatus: payment.refund?.status || "",
            refundAmount: payment.refund?.amount || 0,
          }
        : null,
    };
  });

  return Array.isArray(orders) ? withPayments : withPayments[0];
};

export const getAllOrders = async (query = {}) => {
  try {
    const { page, limit, skip } = normalizePagination(query);

    const filter = {};

    if (query.isActive !== undefined) {
      filter.isActive = query.isActive === "true";
    } else {
      filter.isActive = true;
    }

    if (query.orderStatus) {
      filter.orderStatus = query.orderStatus;
    }

    if (query.paymentStatus) {
      filter.paymentStatus = query.paymentStatus;
    }

    if (query.userId) {
      ensureValidObjectId(query.userId, "user");
      filter.user = query.userId;
    }

    const [orders, total] = await Promise.all([
      attachOrderRelations(
        Order.find(filter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
      ),
      Order.countDocuments(filter),
    ]);

    const ordersWithPayments = await attachPaymentSummaries(orders);

    return {
      pagination: buildPaginationMeta({ total, page, limit }),
      orders: await Promise.all(
        ordersWithPayments.map((order) => normalizeOrderImages(order))
      ),
    };
  } catch (error) {
    rethrowOrderServiceError(error, "Failed to fetch orders");
  }
};

export const getOrderById = async (orderId) => {
  try {
    const filter = buildOrderLookupFilter(orderId);
    if (!filter) {
      throw badRequest("Order id is required");
    }

    const order = ensureFound(
      await attachOrderRelations(Order.findOne(filter)),
      "Order not found"
    );

    const orderWithPayment = await attachPaymentSummaries(order);

    return await normalizeOrderImages(orderWithPayment);
  } catch (error) {
    rethrowOrderServiceError(error, "Failed to fetch order");
  }
};

export const trackOrder = async (orderId, requester) => {
  try {
    const filter = buildOrderLookupFilter(orderId);
    if (!filter) {
      throw badRequest("Order id is required");
    }

    const order = ensureFound(
      await attachOrderRelations(Order.findOne(filter)),
      "Order not found"
    );

    ensureOrderAccess(order, requester);

    const orderData = order.toObject ? order.toObject() : order;

    if (orderData.shipment?.trackingId || orderData.shipment?.courierName) {
      orderData.tracking = {
        trackingId: orderData.shipment.trackingId || "",
        courierName: orderData.shipment.courierName || "",
        trackingUrl: orderData.shipment.trackingUrl || "",
      };
    }

    return await normalizeOrderImages(orderData);
  } catch (error) {
    rethrowOrderServiceError(error, "Failed to fetch order");
  }
};

export const updateMyOrder = async (orderId, userId, payload) => {
  try {
    ensureValidObjectId(orderId, "order");
    ensureValidObjectId(userId, "user");

    const order = ensureFound(
      await Order.findOne({ _id: orderId, isActive: true }),
      "Order not found"
    );

    if (!order.user || order.user.toString() !== userId) {
      throw forbidden("You are not allowed to update this order");
    }

    if (!["pending"].includes(order.orderStatus)) {
      throw badRequest("Order cannot be updated after confirmation");
    }

    if (payload.shippingAddress) {
      order.shippingAddress = {
        ...(order.shippingAddress?.toObject?.() || order.shippingAddress),
        ...payload.shippingAddress,
      };

      order.markModified("shippingAddress");
    }

    await order.save();

    return await normalizeOrderImages(
      await attachOrderRelations(Order.findById(order._id))
    );
  } catch (error) {
    rethrowOrderServiceError(error, "Failed to update order");
  }
};

export const updateOrderStatus = async (orderId, payload) => {
  try {
    ensureValidObjectId(orderId, "order");

    const order = ensureFound(
      await Order.findOne({ _id: orderId, isActive: true }),
      "Order not found"
    );

    const inventoryAdjustments = [];

    const rawTrackingId =
      payload.trackingId ??
      payload.shipment?.trackingId ??
      payload.trackingNumber ??
      "";

    const rawCourierName =
      payload.courierName ??
      payload.shipment?.courierName ??
      payload.courier ??
      "";

    const rawTrackingUrl =
      payload.trackingUrl ??
      payload.shipment?.trackingUrl ??
      "";

    if (!order.shipment) {
      order.shipment = {};
    }

    const hasTrackingId =
      typeof rawTrackingId === "string" && rawTrackingId.trim().length > 0;

    const hasCourierName =
      typeof rawCourierName === "string" && rawCourierName.trim().length > 0;

    const requestedStatus = payload.orderStatus;

    const trackingId = hasTrackingId
      ? rawTrackingId.trim()
      : order.shipment?.trackingId || "";

    const courierName = hasCourierName
      ? rawCourierName.trim()
      : order.shipment?.courierName || "";

    if (hasTrackingId) {
      order.shipment.trackingId = trackingId;
    }

    if (hasCourierName) {
      order.shipment.courierName = courierName;
    }

    if (typeof rawTrackingUrl === "string" && rawTrackingUrl.trim()) {
      order.shipment.trackingUrl = rawTrackingUrl.trim();
    }

    if (requestedStatus) {
      const currentStatus = order.orderStatus;

      if (currentStatus === requestedStatus) {
        throw badRequest(`Order is already in '${currentStatus}' status`);
      }

      const allowedNextStatuses = STATUS_FLOW[currentStatus] || [];

      if (!allowedNextStatuses.includes(requestedStatus)) {
        throw badRequest(
          `Cannot change order status from '${currentStatus}' to '${requestedStatus}'`
        );
      }


      if (requestedStatus === "confirmed") {
        if (currentStatus !== "pending") {
          throw badRequest("Only pending orders can be confirmed");
        }

        const productIds = order.items.map((item) => {
          ensureValidObjectId(item.product, "product");
          return item.product.toString();
        });

        const products = await Product.find({
          _id: { $in: productIds },
          isActive: true,
        });

        const productMap = new Map(
          products.map((product) => [product.id, product])
        );

        const touchedProducts = new Set();

        for (const item of order.items) {
          const productId = item.product.toString();

          const product = ensureFound(
            productMap.get(productId),
            `Product not found for id ${productId}`
          );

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

          inventoryAdjustments.push({
            product,
            variant,
            originalStock: variant.stock,
            quantity: item.quantity,
          });
        }

        try {
          for (const adjustment of inventoryAdjustments) {
            adjustment.variant.stock -= adjustment.quantity;
            touchedProducts.add(adjustment.product);
          }

          await Promise.all(
            Array.from(touchedProducts, (product) => product.save())
          );
        } catch (error) {
          if (inventoryAdjustments.length > 0) {
            await rollbackInventory(inventoryAdjustments);
          }
          throw error;
        }
      }

      if (requestedStatus === "dispatched") {
        if (currentStatus !== "confirmed") {
          throw badRequest("Only confirmed orders can be dispatched");
        }

        if (!trackingId) {
          throw badRequest("Tracking id is required before dispatching an order");
        }

        if (!courierName) {
          throw badRequest("Courier name is required before dispatching an order");
        }

        order.shipment.trackingId = trackingId;
        order.shipment.courierName = courierName;

        if (!order.shipment.dispatchedAt) {
          order.shipment.dispatchedAt = new Date();
        }
      }

      if (requestedStatus === "delivered") {
        if (currentStatus !== "dispatched") {
          throw badRequest("Only dispatched orders can be delivered");
        }

        if (!order.shipment?.trackingId || !order.shipment?.courierName) {
          throw badRequest("Order must be dispatched before delivery");
        }
      }

      if (requestedStatus === "cancelled") {
        throw badRequest("Order cancellation is only allowed by the user");
      }

      order.orderStatus = requestedStatus;

      if (requestedStatus === "delivered" && !order.shipment.deliveredAt) {
        order.shipment.deliveredAt = new Date();
      }
    }

    if (payload.paymentStatus) {
      const nextPaymentStatus = String(payload.paymentStatus).trim().toLowerCase();

      if (isOnlineOrderPayment(order.paymentMethod)) {
        throw badRequest(
          "Online payment status is updated only after Razorpay confirms the payment"
        );
      }

      if (nextPaymentStatus !== "paid") {
        throw badRequest("Cash on delivery can only be marked as paid");
      }

      if (order.orderStatus !== "delivered") {
        throw badRequest(
          "Cash can be marked received only after the order is delivered"
        );
      }

      if (order.paymentStatus === "paid") {
        throw badRequest("Cash is already marked as received for this order");
      }

      order.paymentStatus = "paid";

      if (!order.paidAt) {
        order.paidAt = new Date();
      }

      await recordCodPaymentReceived(order);
    }

    try {
      await order.save();
    } catch (error) {
      if (inventoryAdjustments.length > 0) {
        await rollbackInventory(inventoryAdjustments);
      }
      throw error;
    }

    return await normalizeOrderImages(
      await attachOrderRelations(Order.findById(order._id))
    );
  } catch (error) {
    rethrowOrderServiceError(error, "Failed to update order");
  }
};

export const cancelOrder = async (orderId, userId) => {
  try {
    ensureValidObjectId(orderId, "order");
    ensureValidObjectId(userId, "user");

    const order = ensureFound(
      await Order.findOne({ _id: orderId, isActive: true }),
      "Order not found"
    );
    const inventoryAdjustments = [];

    if (!order.user || order.user.toString() !== userId) {
      throw forbidden("You are not allowed to cancel this order");
    }

    if (!["pending", "confirmed"].includes(order.orderStatus)) {
      throw badRequest("Only pending or confirmed orders can be cancelled");
    }

    const previousStatus = order.orderStatus;
    order.orderStatus = "cancelled";

    if (previousStatus === "confirmed") {
      const productIds = order.items.map((item) => {
        ensureValidObjectId(item.product, "product");
        return item.product.toString();
      });

      const products = await Product.find({
        _id: { $in: productIds },
      });
      const productMap = new Map(products.map((product) => [product.id, product]));
      const touchedProducts = new Set();

      for (const item of order.items) {
        const productId = item.product.toString();
        const product = ensureFound(
          productMap.get(productId),
          `Product not found for id ${productId}`
        );
        const variant = findVariantByWeight(product, item.weight);

        if (!variant) {
          throw badRequest(
            `Variant '${item.weight}' is not available for product '${product.name}'`
          );
        }

        inventoryAdjustments.push({
          product,
          variant,
          originalStock: variant.stock,
          quantity: -item.quantity,
        });
      }

      for (const adjustment of inventoryAdjustments) {
        adjustment.variant.stock -= adjustment.quantity;
        touchedProducts.add(adjustment.product);
      }

      await Promise.all(Array.from(touchedProducts, (product) => product.save()));
    }

    if (
      isOnlineOrderPayment(order.paymentMethod) &&
      order.paymentStatus === "paid"
    ) {
      const payment = ensureFound(
        await Payment.findOne({ orderId: order._id, userId }),
        "Payment record not found for this order"
      );

      try {
        const razorpay = getRazorpayInstance();
        const refund = await razorpay.payments.refund(payment.razorpayPaymentId, {
          amount: Math.round(order.totalAmount * 100),
        });

        payment.status = "refunded";
        payment.refund = {
          razorpayRefundId: refund.id || "",
          amount: Number(refund.amount || 0) / 100,
          status: refund.status || "processed",
          refundedAt: new Date(),
        };
        await payment.save();

        order.paymentStatus = "refunded";
      } catch (error) {
        payment.refund = {
          razorpayRefundId: "",
          amount: order.totalAmount,
          status: "failed",
          refundedAt: null,
        };
        await payment.save();
        order.paymentStatus = "failed";
        await order.save();
        rethrowPaymentServiceError(error, "Failed to refund cancelled order");
      }
    }

    try {
      await order.save();
    } catch (error) {
      if (inventoryAdjustments.length > 0) {
        await rollbackInventory(inventoryAdjustments);
      }

      throw error;
    }

    return await normalizeOrderImages(
      await attachOrderRelations(Order.findById(order._id))
    );
  } catch (error) {
    rethrowOrderServiceError(error, "Failed to cancel order");
  }
};

const toGuestOrderView = async (order) => {
  const withPayment = await attachPaymentSummaries(order);
  const normalized = await normalizeOrderImages(withPayment);
  const shipment = normalized.shipment || {};

  return {
    id: normalized._id,
    orderStatus: normalized.orderStatus,
    paymentStatus: normalized.paymentStatus,
    paymentMethod: normalized.paymentMethod,
    phoneVerified: Boolean(normalized.phoneVerified),
    items: normalized.items,
    shippingAddress: normalized.shippingAddress,
    shipment: {
      courierName: shipment.courierName || "",
      trackingId: shipment.trackingId || "",
      trackingUrl: shipment.trackingUrl || "",
      dispatchedAt: shipment.dispatchedAt || null,
      deliveredAt: shipment.deliveredAt || null,
    },
    subtotalAmount: normalized.subtotalAmount,
    shippingAmount: normalized.shippingAmount,
    totalAmount: normalized.totalAmount,
    placedAt: normalized.placedAt,
    paidAt: normalized.paidAt,
    payment: normalized.payment
      ? {
          status: normalized.payment.status,
          amount: normalized.payment.amount,
        }
      : null,
  };
};

export const getGuestOrder = async (guestOrderToken) => {
  try {
    if (!isGuestToken(guestOrderToken)) {
      throw forbidden("Order access is not valid");
    }

    const order = ensureFound(
      await Order.findOne({
        guestAccessTokenHash: hashGuestToken(guestOrderToken),
        isActive: true,
      }),
      "Order not found"
    );

    return toGuestOrderView(order);
  } catch (error) {
    rethrowOrderServiceError(error, "Failed to fetch order");
  }
};

export const updateShipment = async (orderId, payload) => {
  try {
    ensureValidObjectId(orderId, "order");

    if (payload?.paymentStatus || payload?.orderStatus) {
      throw badRequest("Shipment updates cannot change payment or order status");
    }

    const order = ensureFound(
      await Order.findOne({ _id: orderId, isActive: true }),
      "Order not found"
    );

    const previousPaymentStatus = order.paymentStatus;

    if (!order.shipment) {
      order.shipment = {};
    }

    order.shipment.courierName = String(payload.courierName || "").trim();
    order.shipment.trackingId = String(payload.trackingNumber || payload.trackingId || "").trim();
    order.shipment.trackingUrl = String(payload.trackingUrl || "").trim();

    if (!order.shipment.dispatchedAt && order.orderStatus === "dispatched") {
      order.shipment.dispatchedAt = new Date();
    }

    order.paymentStatus = previousPaymentStatus;
    await order.save();

    return await normalizeOrderImages(
      await attachOrderRelations(Order.findById(order._id))
    );
  } catch (error) {
    rethrowOrderServiceError(error, "Failed to update shipment");
  }
};

export const updateOrderActiveStatus = async (orderId, payload) => {
  try {
    ensureValidObjectId(orderId, "order");

    if (typeof payload?.isActive !== "boolean") {
      throw badRequest("isActive must be a boolean value");
    }

    const order = ensureFound(await Order.findById(orderId), "Order not found");

    order.isActive = payload.isActive;
    await order.save();

    return await normalizeOrderImages(
      await attachOrderRelations(Order.findById(order._id))
    );
  } catch (error) {
    rethrowOrderServiceError(error, "Failed to update order active status");
  }
};

export const generateOrderLabel = async (orderId) => {
  try {
    ensureValidObjectId(orderId, "order");

    const order = ensureFound(
      await attachOrderRelations(
        Order.findById(orderId)
      ),
      "Order not found"
    );

    const data = order.toObject ? order.toObject() : order;

    const html = buildOrderLabelHtml(data);

    let browser;
    try {
      browser = await launchLabelBrowser();
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: "domcontentloaded" });

      return await page.pdf({
        width: "6in",
        height: "4in",
        margin: {
          top: "0",
          right: "0",
          bottom: "0",
          left: "0",
        },
        preferCSSPageSize: true,
        printBackground: true,
      });
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
    }
  } catch (error) {
    const detail = String(error?.message || error || "");
    if (
      detail.includes("shared libraries") ||
      detail.includes("Failed to launch the browser process") ||
      detail.includes("libatk")
    ) {
      rethrowOrderServiceError(
        error,
        "Failed to generate label: Chrome dependencies missing on the server. Install Chrome shared libraries on EC2 (atk, cups-libs, gtk3, nss, etc.), then restart the API."
      );
    }

    rethrowOrderServiceError(error, "Failed to generate label");
  }
};