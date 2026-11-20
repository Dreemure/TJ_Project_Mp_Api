import { gatewayRequest } from '../services/gateway.service.js';

const JAVA_CART_PATH = '/trade/v2/carts';

interface JavaCartItem {
  id: string | number;
  courseId: string | number;
  courseName?: string;
  coverUrl?: string;
  price?: number;
  nowPrice?: number;
  expired?: boolean;
}

export async function listCart(userId: string) {
  const items = await gatewayRequest<JavaCartItem[]>(JAVA_CART_PATH, { userId });
  return (items ?? []).map((item) => ({
    id: String(item.id),
    courseId: String(item.courseId),
    name: item.courseName || '课程',
    coverUrl: item.coverUrl || '',
    price: item.nowPrice ?? item.price ?? 0,
    expired: item.expired === true,
  }));
}

export async function addCartCourse(userId: string, courseId: string): Promise<void> {
  await gatewayRequest(JAVA_CART_PATH, { userId, method: 'POST', body: { courseId } });
}

export async function removeCartItems(userId: string, ids: string): Promise<void> {
  await gatewayRequest(JAVA_CART_PATH, { userId, method: 'DELETE', query: { ids } });
}
