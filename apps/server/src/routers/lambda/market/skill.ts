import debug from 'debug';
import { z } from 'zod';

import { publicProcedure, router } from '@/libs/trpc/lambda';
import { marketUserInfo, serverDatabase } from '@/libs/trpc/lambda/middleware';
import { MarketService } from '@/server/services/market';
import { SkillSorts } from '@/types/discover';

import { type MarketRequestContext, withMarketAccessTokenFallback } from './marketAccessToken';
import { mapMarketError } from './marketError';

const log = debug('lambda-router:market:skill');

interface PublicMarketContext extends MarketRequestContext {
  marketService: MarketService;
}

const withPublicMarketFallback = <T>(
  ctx: PublicMarketContext,
  operation: (marketService: MarketService) => Promise<T>,
): Promise<T> =>
  withMarketAccessTokenFallback(ctx, (accessToken) =>
    operation(
      accessToken === ctx.marketAccessToken
        ? ctx.marketService
        : new MarketService({ accessToken, userInfo: ctx.marketUserInfo }),
    ),
  );

// Public procedure with optional user info for trusted client token
const marketProcedure = publicProcedure
  .use(serverDatabase)
  .use(marketUserInfo)
  .use(async ({ ctx, next }) => {
    return next({
      ctx: {
        marketService: new MarketService({
          accessToken: ctx.marketAccessToken,
          userInfo: ctx.marketUserInfo,
        }),
      },
    });
  });

export const skillRouter = router({
  getSkillCategories: marketProcedure
    .input(
      z
        .object({
          locale: z.string().optional(),
          q: z.string().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      log('getSkillCategories input: %O', input);

      try {
        return await withPublicMarketFallback(ctx, (marketService) =>
          marketService.getSkillCategories(input),
        );
      } catch (error) {
        log('Error fetching skill categories: %O', error);
        throw mapMarketError(error, 'Failed to fetch skill categories');
      }
    }),

  getSkillComments: marketProcedure
    .input(
      z.object({
        identifier: z.string(),
        order: z.enum(['asc', 'desc']).optional(),
        page: z.number().optional(),
        pageSize: z.number().optional(),
        sort: z.enum(['createdAt', 'upvotes']).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      log('getSkillComments input: %O', input);

      try {
        const { identifier, ...params } = input;
        return await withPublicMarketFallback(ctx, (marketService) =>
          marketService.getSkillComments(identifier, params),
        );
      } catch (error) {
        log('Error fetching skill comments: %O', error);
        throw mapMarketError(error, 'Failed to fetch skill comments');
      }
    }),

  getSkillDetail: marketProcedure
    .input(
      z.object({
        identifier: z.string(),
        locale: z.string().optional(),
        version: z.string().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      log('getSkillDetail input: %O', input);

      try {
        // Keep this path lean: it also backs per-skill icon/metadata lookups
        // (e.g. the chat tools panel renders one detail query per installed
        // skill), so it must stay a single upstream request. Related skills
        // are composed client-side from getSkillList (useFetchRelatedSkills).
        return await withPublicMarketFallback(ctx, async (marketService) => {
          const detail = await marketService.getSkillDetail(input.identifier, {
            locale: input.locale,
            version: input.version,
          });

          return {
            ...detail,
            downloadUrl: marketService.getSkillDownloadUrl(input.identifier, input.version),
          };
        });
      } catch (error) {
        log('Error fetching skill detail: %O', error);
        throw mapMarketError(error, 'Failed to fetch skill detail');
      }
    }),

  getSkillList: marketProcedure
    .input(
      z
        .object({
          category: z.string().optional(),
          locale: z.string().optional(),
          order: z.enum(['asc', 'desc']).optional(),
          page: z.number().optional(),
          pageSize: z.number().optional(),
          q: z.string().optional(),
          sort: z.nativeEnum(SkillSorts).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      log('getSkillList input: %O', input);

      try {
        return await withPublicMarketFallback(ctx, (marketService) =>
          marketService.searchSkill(input ?? {}),
        );
      } catch (error) {
        log('Error fetching skill list: %O', error);
        throw mapMarketError(error, 'Failed to fetch skill list');
      }
    }),

  getSkillRatingDistribution: marketProcedure
    .input(z.object({ identifier: z.string() }))
    .query(async ({ input, ctx }) => {
      log('getSkillRatingDistribution input: %O', input);

      try {
        return await withPublicMarketFallback(ctx, (marketService) =>
          marketService.getSkillRatingDistribution(input.identifier),
        );
      } catch (error) {
        log('Error fetching skill rating distribution: %O', error);
        throw mapMarketError(error, 'Failed to fetch skill rating distribution');
      }
    }),
});
