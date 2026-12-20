/**
 * OrderManager — order lifecycle (create / fill / cancel) for Phase 2.
 * Demo phase: orders fill immediately at the simulated price. A real
 * `ExchangeAdapter` implementation will replace the fill logic later.
 */
import type { OrderSide, OrderStatus } from '../types'
import { serverNowMs } from './serverClock'

export interface Order {
  id: string
  userId: string
  symbol: string
  side: OrderSide
  amountUsd: number
  priceUsd: number
  status: OrderStatus
  createdAt: number
}

export interface OrderManager {
  createOrder(order: Omit<Order, 'id' | 'status' | 'createdAt'>): Promise<Order>
  cancelOrder(orderId: string): Promise<Order>
  listOrders(userId: string): Promise<Order[]>
}

/** In-memory demo OrderManager. Demo orders fill immediately at the
 * simulated price; there is no real exchange behind them. */
export class InMemoryOrderManager implements OrderManager {
  private orders = new Map<string, Order>()

  async createOrder(order: Omit<Order, 'id' | 'status' | 'createdAt'>): Promise<Order> {
    const created: Order = {
      ...order,
      id: `ord_${serverNowMs()}_${Math.random().toString(36).slice(2, 8)}`,
      status: 'CLOSED',
      createdAt: serverNowMs(),
    }
    this.orders.set(created.id, created)
    return created
  }

  async cancelOrder(orderId: string): Promise<Order> {
    const order = this.orders.get(orderId)
    if (!order) throw new Error('Order not found.')
    const cancelled: Order = { ...order, status: 'CANCELLED' }
    this.orders.set(orderId, cancelled)
    return cancelled
  }

  async listOrders(userId: string): Promise<Order[]> {
    return [...this.orders.values()]
      .filter((o) => o.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
  }
}
