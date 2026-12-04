import {t as tr,getLocale} from './i18n.ts';
import type { ActivityDetail, ChatRequest, DeliveryReviewMode } from './generated/contracts';
export type ActivityComposeContext = {
    goalId: string;
    continued: boolean;
    questionId?: string;
};
export function activityMessageScope(context?: ActivityComposeContext): Pick<ChatRequest, 'continuedFromGoalId' | 'expectedGoalId' | 'replyTo'> {
    return !context ? {} : { ...(context.continued ? { continuedFromGoalId: context.goalId } : { expectedGoalId: context.goalId }), ...(context.questionId ? { replyTo: context.questionId } : {}) };
}
export function reviewActivityRequest(activity: ActivityDetail, mode: DeliveryReviewMode): ChatRequest & {
    reviewRequest: NonNullable<ChatRequest['reviewRequest']>;
} {
    if (!activity.goalId || !activity.review?.available)
        throw new Error(activity.review?.blockedReason ?? tr("\u5F53\u524D\u8303\u56F4\u4E0D\u53EF\u68C0\u67E5\uFF0C\u8BF7\u91CD\u65B0\u8BFB\u53D6\u8BB0\u5F55"));
    return { message: mode === 'missing_only' ? tr("\u8BF7\u6309\u672C\u4EFB\u52A1\u5DF2\u786E\u8BA4\u7684\u8981\u6C42\uFF0C\u53EA\u8865\u67E5\u5F53\u524D\u5DF2\u6709\u6210\u679C\u7684\u672A\u68C0\u67E5\u9879\uFF1B\u4E0D\u65B0\u589E\u6216\u4FEE\u6539\u56FE\u7247\u3002") : tr("\u8BF7\u6309\u672C\u4EFB\u52A1\u5DF2\u786E\u8BA4\u7684\u8981\u6C42\uFF0C\u91CD\u65B0\u68C0\u67E5\u5F53\u524D\u5DF2\u6709\u6210\u679C\u7684\u5168\u90E8\u68C0\u67E5\u6761\u4EF6\uFF1B\u4E0D\u65B0\u589E\u6216\u4FEE\u6539\u56FE\u7247\u3002"),
        ...activityMessageScope({ goalId: activity.goalId, continued: activity.canContinue }),
        contextRefs: activity.review.outputs.map(o => ({ assetId: o.assetId, ...(typeof o.version === 'number' ? { version: o.version } : {}) })),
        reviewRequest: { goalId: activity.goalId, scopeHash: activity.review.scopeHash, mode } };
}
