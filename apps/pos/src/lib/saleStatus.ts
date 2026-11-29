/** `paid` < `part_refunded` < `refunded` < `void` (02 §4). */
export const SALE_STATUS_RANK: Record<string, number> = {
  paid: 0,
  part_refunded: 1,
  refunded: 2,
  void: 3,
};
