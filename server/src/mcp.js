import crypto from 'node:crypto';
import {
  appendMuseTaskLog,
  pickOnlineSgWorker,
  sendInteractiveCommandToWorker,
  recordItemsForMuseTask,
  markMuseKeywordExplored,
  markMuseShopExplored,
  refreshMuseTaskLinkCount,
} from './muse.js';
import { parseTargetsInput, spawnJobsForCampaign } from './scheduler.js';
import { evaluateProductsForWebhooks, flushWebhookQueue } from './webhook.js';
import { startAgentPipeline, getAgentPipelineState } from './agent-pipeline.js';

const SERVER_INFO = {
  name: 'shopee-sg-muse-dispatcher',
  version: '2.1.0',
};

const SYSTEM_INSTRUCTIONS = `Bạn là Muse AI đang kết nối với hệ thống Shopee Singapore Team Intel (shopee.sg / SGD).
Quy trình làm việc chuẩn khi người dùng giao việc cào link sản phẩm:
1. Gọi 'muse_get_next_task' để đọc nhiệm vụ tiếp theo từ Bảng Giao Việc (ngách, mục tiêu số link, điều kiện giá SGD/lượt bán).
2. Kiểm tra danh sách 'online_workers'. Nếu chưa có Chrome Worker nào online, gọi 'muse_manage_chrome_fleet' với action='spawn_and_start' để bật Chrome ngay trong Server.
3. Dựa vào mô tả ngách (niche_brief), tự suy luận 5-12 từ khoá tiếng Anh chuẩn thị trường Singapore (VD: HDB, condo, space saving, foldable...).
4. Lần lượt gọi 'muse_browse_search_sg' cho từng từ khoá để điều khiển Chrome + Extension lướt shopee.sg như người thật và hút toàn bộ link sản phẩm.
5. Quan sát 'top_discovered_shops' trả về từ kết quả tìm kiếm: nếu thấy Shop uy tín có nhiều SP bán chạy đúng ngách, gọi 'muse_explore_shop_sg' để hút thêm link sản phẩm chủ lực của Shop đó.
6. Khi đã đủ số lượng link mục tiêu (hoặc quét hết hướng từ khoá), gọi 'muse_get_task_links' để rà soát nhanh, dùng 'muse_exclude_irrelevant_links' loại bỏ các SP sai ngách/phụ kiện rác nếu có, rồi gọi 'muse_complete_task' để bàn giao kết quả và tiếp tục nhiệm vụ kế tiếp.`;

export const MCP_TOOLS = [
  {
    name: 'muse_manage_chrome_fleet',
    description:
      'Quản lý dàn trình duyệt Chrome chạy ngay trong Server (liệt kê, tự động khởi tạo & bật 1-5 Chrome chạy ngầm đã nạp sẵn Shopee SG Extension, hoặc tắt Chrome). Dùng khi chưa có Chrome Worker nào online.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'spawn_and_start', 'start', 'stop'],
          description: 'Hành động: list (xem dàn Chrome), spawn_and_start (tạo & bật Chrome mới), start (bật Chrome có sẵn), stop (tắt Chrome).',
        },
        count: {
          type: 'integer',
          description: 'Số lượng Chrome muốn khởi tạo & bật khi action=spawn_and_start (1-5, mặc định 1).',
        },
        instance_id: {
          type: 'string',
          description: 'ID của Chrome cụ thể khi dùng action=start hoặc stop (VD: CHROME-SG-01).',
        },
        headless: {
          type: 'boolean',
          description: 'Chạy ngầm trong Server (true, mặc định) hay hiện cửa sổ (false).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'muse_get_next_task',
    description:
      'Lấy nhiệm vụ cào link sản phẩm Shopee Singapore tiếp theo từ Bảng Giao Việc (hoặc xem chi tiết 1 task_id cụ thể), kèm danh sách Chrome Worker đang online.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Tuỳ chọn: chỉ định mã task_id cụ thể. Bỏ trống để tự lấy nhiệm vụ ưu tiên tiếp theo.',
        },
      },
    },
  },
  {
    name: 'muse_browse_search_sg',
    description:
      'Điều khiển Chrome + Extension mở trang tìm kiếm shopee.sg theo từ khoá tiếng Anh do Muse nghĩ ra, cuộn trang mượt như người thật để kích hoạt Extension hút toàn bộ link sản phẩm + chỉ số + danh sách Shop nổi bật.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Mã nhiệm vụ hiện tại (lấy từ muse_get_next_task).' },
        keyword: { type: 'string', description: 'Từ khoá tìm kiếm trên shopee.sg (ưu tiên tiếng Anh chuẩn Singapore).' },
        pages: { type: 'integer', description: 'Số trang muốn lướt (1-3, mặc định 1).' },
        sort_by: {
          type: 'string',
          enum: ['relevancy', 'sales', 'ctime'],
          description: 'Kiểu sắp xếp trên Shopee SG: relevancy (liên quan), sales (bán chạy), ctime (mới nhất).',
        },
        worker_id: { type: 'string', description: 'Tuỳ chọn: chỉ định Chrome Worker cụ thể.' },
      },
      required: ['task_id', 'keyword'],
    },
  },
  {
    name: 'muse_explore_shop_sg',
    description:
      'Điều khiển Chrome + Extension ghé vào một Shop tiềm năng trên shopee.sg (theo shop_id phát hiện được), lướt như người thật và hút toàn bộ link sản phẩm bán chạy của Shop đó.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Mã nhiệm vụ hiện tại.' },
        shop_id: { type: 'string', description: 'Shop ID số trên shopee.sg (VD: "91827364").' },
        pages: { type: 'integer', description: 'Số trang SP của shop muốn lướt (1-3, mặc định 2).' },
        sort_by: {
          type: 'string',
          enum: ['sales', 'pop', 'ctime'],
          description: 'Sắp xếp sản phẩm trong shop: sales (bán chạy, mặc định), pop (phổ biến), ctime (mới lên kệ).',
        },
        worker_id: { type: 'string', description: 'Tuỳ chọn: chỉ định Chrome Worker cụ thể.' },
      },
      required: ['task_id', 'shop_id'],
    },
  },
  {
    name: 'muse_harvest_affiliate_sg',
    description:
      'Nếu có Chrome Worker đã đăng nhập affiliate.shopee.sg: quét thẳng danh sách sản phẩm có Hoa hồng cao theo từ khoá ngách.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Mã nhiệm vụ hiện tại.' },
        keyword: { type: 'string', description: 'Từ khoá tìm kiếm trên affiliate.shopee.sg.' },
        pages: { type: 'integer', description: 'Số trang (mỗi trang 50 offer, 1-3, mặc định 1).' },
        worker_id: { type: 'string', description: 'Tuỳ chọn: chỉ định Chrome Worker Affiliate.' },
      },
      required: ['task_id', 'keyword'],
    },
  },
  {
    name: 'muse_get_task_links',
    description:
      'Xem danh sách link sản phẩm Shopee SG mà Extension đã gom được cho nhiệm vụ hiện tại (kèm tên, giá SGD, sold_30d, điểm cơ hội) để kiểm tra chất lượng và tiến độ.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Mã nhiệm vụ hiện tại.' },
        limit: { type: 'integer', description: 'Số dòng trả về (mặc định 50, tối đa 200).' },
        offset: { type: 'integer', description: 'Vị trí phân trang (mặc định 0).' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'muse_exclude_irrelevant_links',
    description:
      'Loại bỏ các sản phẩm không đúng ngách / phụ kiện lẻ / hàng rác khỏi danh sách link bàn giao của nhiệm vụ dựa trên đánh giá ngữ nghĩa của Muse AI.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Mã nhiệm vụ hiện tại.' },
        item_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Danh sách item_id cần loại khỏi kết quả nhiệm vụ.',
        },
        reason: { type: 'string', description: 'Lý do loại bỏ ngắn gọn.' },
      },
      required: ['task_id', 'item_ids'],
    },
  },
  {
    name: 'muse_complete_task',
    description:
      'Hoàn tất bàn giao nhiệm vụ sau khi đã gom đủ link sản phẩm chất lượng, lưu tóm tắt phân tích ngách của Muse và tuỳ chọn thêm các Shop ngon vào Watchlist theo dõi 12h.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Mã nhiệm vụ cần chốt hoàn thành.' },
        ai_summary: {
          type: 'string',
          description: 'Báo cáo ngắn gọn của Muse: các từ khoá hiệu quả nhất, các shop nổi bật và nhận xét ngách.',
        },
        watchlist_shop_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tuỳ chọn: danh sách shop_id tiềm năng muốn đưa vào Watchlist tự động theo dõi mỗi 12h.',
        },
      },
      required: ['task_id', 'ai_summary'],
    },
  },
  {
    name: 'run_sg_video_pipeline',
    description:
      'Chạy trọn bộ quy trình AI Agent 5 bước tự động cho thị trường Shopee Singapore: (1) Tìm từ khóa bằng Muse API -> (2) Tìm sản phẩm & hoa hồng bằng API Shopee -> (3) Lọc hoa hồng > 1 USD (quy đổi SGD) -> (4) Lấy ảnh & mô tả chi tiết -> (5) Xuất file Excel chuẩn flow-video-mau.xlsx (sheet "San pham", 6 cột) cho tool edit video AI.',
    inputSchema: {
      type: 'object',
      properties: {
        niche: { type: 'string', description: 'Chủ đề / ngách sản phẩm (VD: "smart kitchen gadgets", "pet accessories").' },
        keyword_count: { type: 'integer', description: 'Số từ khóa lấy từ Muse API (mặc định 6).' },
        min_usd: { type: 'number', description: 'Ngưỡng hoa hồng tối thiểu theo USD (mặc định 1.0).' },
        usd_to_sgd: { type: 'number', description: 'Tỷ giá USD -> SGD (mặc định 1.35).' },
        max_videos: { type: 'integer', description: 'Số sản phẩm tối đa xuất ra file Excel video AI (mặc định 10).' },
        output_dir: { type: 'string', description: 'Thư mục lưu file Excel (mặc định d:\\shopee-video-pipeline\\data).' },
        images_mode: { type: 'string', enum: ['first', 'comma', 'newline'], description: 'Định dạng cột images (mặc định first).' },
      },
      required: ['niche'],
    },
  },
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function okToolResult(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
    isError: false,
  };
}

function errToolResult(message) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }, null, 2) }],
    isError: true,
  };
}

export async function executeMcpToolCall({ db, chromeManager }, name, args = {}) {
  try {
    if (name === 'muse_manage_chrome_fleet') {
      const action = args.action || 'list';
      if (action === 'list') {
        const instances = await chromeManager.listInstances();
        const workers = await db.all(`SELECT id, name, status, has_storefront, has_affiliate, last_heartbeat FROM workers WHERE region = 'sg'`);
        return okToolResult({ ok: true, chrome_instances: instances, active_workers: workers });
      }

      if (action === 'spawn_and_start') {
        const count = Math.min(5, Math.max(1, Number(args.count) || 1));
        const headless = args.headless !== false;
        let instances = await chromeManager.listInstances();
        const stopped = instances.filter((x) => !x.is_running);
        const toStartIds = stopped.slice(0, count).map((x) => x.id);

        if (toStartIds.length < count) {
          const created = await chromeManager.createBatchInstances({
            count: count - toStartIds.length,
            prefix: 'CHROME-SG',
            headless,
          });
          for (const c of created) toStartIds.push(c.id);
        }

        const started = [];
        for (const id of toStartIds) {
          const r = await chromeManager.startInstance(id, { headless });
          started.push(r);
        }

        // Wait up to 4.5s for Extension heartbeats to register online
        for (let i = 0; i < 9; i++) {
          await sleep(500);
          const w = await pickOnlineSgWorker(db);
          if (w) break;
        }
        const onlineWorker = await pickOnlineSgWorker(db);
        return okToolResult({
          ok: true,
          started,
          worker_ready: Boolean(onlineWorker),
          active_worker: onlineWorker ? onlineWorker.id : null,
        });
      }

      if (action === 'start') {
        if (!args.instance_id) return errToolResult('Thiếu instance_id để khởi động Chrome.');
        const r = await chromeManager.startInstance(args.instance_id, {
          headless: args.headless !== undefined ? Boolean(args.headless) : undefined,
        });
        await sleep(2000);
        return okToolResult(r);
      }

      if (action === 'stop') {
        if (!args.instance_id) return errToolResult('Thiếu instance_id để tắt Chrome.');
        const r = await chromeManager.stopInstance(args.instance_id);
        return okToolResult(r);
      }

      return errToolResult(`Unknown action: ${action}`);
    }

    if (name === 'muse_get_next_task') {
      let task = null;
      if (args.task_id) {
        task = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [String(args.task_id)]);
      } else {
        // Resume in_progress first, else pick top pending task
        task = await db.get(
          `SELECT * FROM muse_tasks WHERE status IN ('in_progress', 'pending')
           ORDER BY CASE WHEN status = 'in_progress' THEN 0 ELSE 1 END, priority DESC, created_at ASC
           LIMIT 1`
        );
      }

      const instances = await chromeManager.listInstances();
      const now = Date.now();
      const workers = await db.all(`SELECT * FROM workers WHERE region = 'sg'`);
      const onlineWorkers = workers
        .filter((w) => now - Number(w.last_heartbeat) <= 90000 && w.status !== 'paused_captcha')
        .map((w) => ({ id: w.id, name: w.name, has_storefront: !!w.has_storefront, has_affiliate: !!w.has_affiliate }));

      if (!task) {
        return okToolResult({
          ok: true,
          has_task: false,
          message: 'Hiện không còn nhiệm vụ nào đang chờ trong Bảng Giao Việc.',
          online_workers: onlineWorkers,
          server_chrome_instances: instances.length,
        });
      }

      if (task.status === 'pending') {
        await db.run(`UPDATE muse_tasks SET status = 'in_progress', started_at = ? WHERE id = ?`, [now, task.id]);
        task.status = 'in_progress';
        await appendMuseTaskLog(db, task.id, '🤖 Muse AI đã nhận nhiệm vụ qua MCP và bắt đầu phân tích ngách.');
      }

      return okToolResult({
        ok: true,
        has_task: true,
        task: {
          id: task.id,
          title: task.title,
          niche_brief: task.niche_brief,
          target_link_count: Number(task.target_link_count) || 100,
          links_collected_count: Number(task.links_collected_count) || 0,
          constraints: {
            min_price_sgd: Number(task.min_price_sgd) || 0,
            max_price_sgd: Number(task.max_price_sgd) || 0,
            min_sold_30d: Number(task.min_sold_30d) || 0,
            min_rating_star: Number(task.min_rating_star) || 0,
            require_commission: Boolean(Number(task.require_commission)),
          },
          preferred_worker_id: task.preferred_worker_id || '',
          keywords_explored: JSON.parse(task.keywords_explored_json || '[]'),
          shops_explored: JSON.parse(task.shops_explored_json || '[]'),
        },
        online_workers: onlineWorkers,
        hint:
          onlineWorkers.length === 0
            ? 'Chưa có Chrome Worker nào online! Hãy gọi muse_manage_chrome_fleet(action="spawn_and_start", count=1) trước tiên.'
            : 'Đã có Chrome Worker sẵn sàng! Hãy nghĩ các từ khoá tiếng Anh phù hợp cho shopee.sg và gọi muse_browse_search_sg.',
      });
    }

    if (name === 'muse_browse_search_sg') {
      const task = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [String(args.task_id || '')]);
      if (!task) return errToolResult('Không tìm thấy task_id. Hãy gọi muse_get_next_task trước.');

      const keyword = String(args.keyword || '').trim();
      if (!keyword) return errToolResult('Từ khoá (keyword) không được rỗng.');
      const pages = Math.min(3, Math.max(1, Number(args.pages) || 1));
      const sortBy = args.sort_by || 'relevancy';

      let worker = await pickOnlineSgWorker(db, args.worker_id || task.preferred_worker_id, false);
      if (!worker) {
        return errToolResult(
          'Không có Chrome Worker nào đang online trên shopee.sg. Hãy gọi muse_manage_chrome_fleet(action="spawn_and_start", count=1) để bật Chrome trong Server.'
        );
      }

      await appendMuseTaskLog(db, task.id, `🔎 Muse tìm từ khoá "${keyword}" (${pages} trang, sort=${sortBy}) trên [${worker.name}]...`);
      await markMuseKeywordExplored(db, task.id, keyword);

      const cmdRes = await sendInteractiveCommandToWorker(
        worker.id,
        'MUSE_BROWSE_SEARCH',
        { keyword, pages, sortBy },
        55000
      );

      const rec = await recordItemsForMuseTask(
        db,
        task,
        cmdRes.items || [],
        `keyword:${keyword}`,
        worker.id
      );

      await appendMuseTaskLog(
        db,
        task.id,
        `✓ "${keyword}" → bắt được ${rec.totalCaptured} SP, thêm mới ${rec.newForTask} link hợp lệ (Tiến độ: ${rec.taskTotalLinks}/${task.target_link_count})`
      );

      return okToolResult({
        ok: true,
        worker_used: worker.id,
        keyword,
        captured_on_pages: rec.totalCaptured,
        newly_added_links: rec.newForTask,
        task_progress: {
          collected: rec.taskTotalLinks,
          target: Number(task.target_link_count),
          reached_target: rec.taskTotalLinks >= Number(task.target_link_count),
        },
        top_discovered_shops: rec.topShops,
        top_sample_products: rec.sampleItems,
      });
    }

    if (name === 'muse_explore_shop_sg') {
      const task = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [String(args.task_id || '')]);
      if (!task) return errToolResult('Không tìm thấy task_id.');

      const shopId = String(args.shop_id || '').replace(/[^\d]/g, '');
      if (!shopId) return errToolResult('shop_id phải là chuỗi số hợp lệ (VD: "91827364").');
      const pages = Math.min(3, Math.max(1, Number(args.pages) || 2));
      const sortBy = args.sort_by || 'sales';

      const worker = await pickOnlineSgWorker(db, args.worker_id || task.preferred_worker_id, false);
      if (!worker) {
        return errToolResult('Không có Chrome Worker nào online. Gọi muse_manage_chrome_fleet trước.');
      }

      await appendMuseTaskLog(db, task.id, `🏪 Muse lướt vào Shop ID ${shopId} (${pages} trang, sort=${sortBy}) trên [${worker.name}]...`);
      await markMuseShopExplored(db, task.id, shopId);

      const cmdRes = await sendInteractiveCommandToWorker(
        worker.id,
        'MUSE_EXPLORE_SHOP',
        { shopId, pages, sortBy },
        55000
      );

      const rec = await recordItemsForMuseTask(
        db,
        task,
        cmdRes.items || [],
        `shop:${shopId}`,
        worker.id
      );

      await appendMuseTaskLog(
        db,
        task.id,
        `✓ Shop ${shopId} → bắt được ${rec.totalCaptured} SP, thêm mới ${rec.newForTask} link (Tiến độ: ${rec.taskTotalLinks}/${task.target_link_count})`
      );

      return okToolResult({
        ok: true,
        worker_used: worker.id,
        shop_id: shopId,
        captured_on_pages: rec.totalCaptured,
        newly_added_links: rec.newForTask,
        task_progress: {
          collected: rec.taskTotalLinks,
          target: Number(task.target_link_count),
          reached_target: rec.taskTotalLinks >= Number(task.target_link_count),
        },
        top_sample_products: rec.sampleItems,
      });
    }

    if (name === 'muse_harvest_affiliate_sg') {
      const task = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [String(args.task_id || '')]);
      if (!task) return errToolResult('Không tìm thấy task_id.');
      const keyword = String(args.keyword || '').trim();
      if (!keyword) return errToolResult('Thiếu keyword.');
      const pages = Math.min(3, Math.max(1, Number(args.pages) || 1));

      const worker = await pickOnlineSgWorker(db, args.worker_id || task.preferred_worker_id, true);
      if (!worker) {
        return errToolResult(
          'Hiện không có Chrome Worker nào đang mở phiên đăng nhập affiliate.shopee.sg. Hãy dùng muse_browse_search_sg hoặc muse_explore_shop_sg trên storefront shopee.sg.'
        );
      }

      await appendMuseTaskLog(db, task.id, `💰 Muse quét Affiliate Offer SG "${keyword}" trên [${worker.name}]...`);
      await markMuseKeywordExplored(db, task.id, `aff:${keyword}`);

      const cmdRes = await sendInteractiveCommandToWorker(
        worker.id,
        'MUSE_HARVEST_AFFILIATE',
        { keyword, pages },
        55000
      );

      const rec = await recordItemsForMuseTask(
        db,
        task,
        cmdRes.items || [],
        `affiliate:${keyword}`,
        worker.id
      );

      await appendMuseTaskLog(
        db,
        task.id,
        `✓ Affiliate "${keyword}" → thêm mới ${rec.newForTask} link có sẵn Hoa hồng SGD (Tiến độ: ${rec.taskTotalLinks}/${task.target_link_count})`
      );

      return okToolResult({
        ok: true,
        worker_used: worker.id,
        captured_offers: rec.totalCaptured,
        newly_added_links: rec.newForTask,
        task_progress: {
          collected: rec.taskTotalLinks,
          target: Number(task.target_link_count),
        },
        top_sample_products: rec.sampleItems,
      });
    }

    if (name === 'muse_get_task_links') {
      const taskId = String(args.task_id || '');
      const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
      const offset = Math.max(0, Number(args.offset) || 0);

      const rows = await db.all(
        `SELECT l.item_id, l.url, l.discovered_via, p.name, p.shop_id, p.shop_name,
                p.price, p.commission_rate, p.commission_money, p.sold_30d, p.historical_sold,
                p.velocity_daily, p.opportunity_score, p.saturation_score, p.rating_star
         FROM muse_task_links l
         LEFT JOIN products p ON p.region = 'sg' AND p.item_id = l.item_id
         WHERE l.task_id = ? AND l.ai_kept = 1
         ORDER BY COALESCE(p.opportunity_score, 0) DESC, l.captured_at DESC
         LIMIT ? OFFSET ?`,
        [taskId, limit, offset]
      );
      const total = await refreshMuseTaskLinkCount(db, taskId);
      return okToolResult({ ok: true, task_id: taskId, total_kept_links: total, returned: rows.length, links: rows });
    }

    if (name === 'muse_exclude_irrelevant_links') {
      const taskId = String(args.task_id || '');
      const ids = Array.isArray(args.item_ids) ? args.item_ids.map(String).filter(Boolean) : [];
      const reason = String(args.reason || 'Filtered out by Muse AI').slice(0, 160);
      if (!ids.length) return okToolResult({ ok: true, excluded: 0 });

      let excluded = 0;
      for (const id of ids) {
        const r = await db.run(
          `UPDATE muse_task_links SET ai_kept = 0, ai_note = ? WHERE task_id = ? AND item_id = ?`,
          [reason, taskId, id]
        );
        excluded += Number(r?.changes) || 0;
      }
      const remaining = await refreshMuseTaskLinkCount(db, taskId);
      await appendMuseTaskLog(db, taskId, `🧹 Muse AI đã lọc bỏ ${excluded} link không phù hợp (${reason}) → Còn ${remaining} link sạch.`);
      return okToolResult({ ok: true, excluded, remaining_kept_links: remaining });
    }

    if (name === 'muse_complete_task') {
      const taskId = String(args.task_id || '');
      const task = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [taskId]);
      if (!task) return errToolResult('Không tìm thấy task_id.');

      const summary = String(args.ai_summary || '').trim();
      const now = Date.now();
      const finalCount = await refreshMuseTaskLinkCount(db, taskId);

      await db.run(
        `UPDATE muse_tasks SET status = 'completed', ai_summary = ?, completed_at = ?, links_collected_count = ? WHERE id = ?`,
        [summary, now, finalCount, taskId]
      );
      await appendMuseTaskLog(db, taskId, `✅ Hoàn thành nhiệm vụ! Tổng cộng ${finalCount} link sản phẩm sạch. Báo cáo: ${summary}`);

      // Optional: register discovered shops into 12h Watchlist
      let watchlistCreated = false;
      const watchShops = Array.isArray(args.watchlist_shop_ids)
        ? args.watchlist_shop_ids.map((s) => String(s).replace(/[^\d]/g, '')).filter(Boolean)
        : [];
      if (watchShops.length) {
        const targets = parseTargetsInput(watchShops, 'watchlist_shop', 4);
        const camp = {
          id: 'camp_' + crypto.randomUUID(),
          name: `[Muse Watchlist] ${task.title}`,
          region: 'sg',
          mode: 'watchlist_shop',
          targets_json: JSON.stringify(targets),
          auto_commission: 1,
          repeat_hours: 12,
          webhook_rule_id: '',
          status: 'active',
          created_at: now,
        };
        await db.run(
          `INSERT INTO campaigns (id, name, region, mode, targets_json, auto_commission, repeat_hours, status, created_at)
           VALUES (?, ?, 'sg', ?, ?, 1, 12, 'active', ?)`,
          [camp.id, camp.name, camp.mode, camp.targets_json, now]
        );
        await spawnJobsForCampaign(db, camp);
        watchlistCreated = true;
      }

      if (Number(task.auto_webhook)) {
        const keptRows = await db.all(`SELECT item_id FROM muse_task_links WHERE task_id = ? AND ai_kept = 1`, [taskId]);
        const ev = await evaluateProductsForWebhooks(db, 'sg', keptRows.map((x) => x.item_id));
        if (ev.queued > 0) flushWebhookQueue(db).catch(() => {});
      }

      const nextPending = await db.get(`SELECT id, title FROM muse_tasks WHERE status = 'pending' ORDER BY priority DESC, created_at ASC LIMIT 1`);
      return okToolResult({
        ok: true,
        completed_task_id: taskId,
        final_links_count: finalCount,
        watchlist_created: watchlistCreated,
        has_more_pending_tasks: Boolean(nextPending),
        next_pending_task: nextPending || null,
      });
    }

    if (name === 'run_sg_video_pipeline') {
      const state = await startAgentPipeline(
        { db },
        {
          niche: args.niche,
          keyword_count: args.keyword_count,
          min_usd: args.min_usd,
          usd_to_sgd: args.usd_to_sgd,
          max_videos: args.max_videos,
          output_dir: args.output_dir,
          images_mode: args.images_mode,
          wait_for_completion: true,
        }
      );
      return okToolResult({
        ok: state.status === 'completed',
        status: state.status,
        error: state.error || '',
        niche: state.niche,
        keywords: state.keywords,
        raw_count: state.rawCount,
        qualified_count: state.qualifiedCount,
        exported_count: state.exportedCount,
        output_xlsx_path: state.outputPath,
        latest_xlsx_path: state.latestPath,
        items: state.outputItems,
      });
    }

    return errToolResult(`Unknown MCP tool: ${name}`);
  } catch (err) {
    return errToolResult(err && err.message ? err.message : String(err));
  }
}

/**
 * Handle a single JSON-RPC 2.0 MCP message. Returns response object or null (for notifications).
 */
export async function handleMcpJsonRpc(ctx, msg) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }

  // Notifications have no `id`
  if (msg.id === undefined) {
    return null;
  }

  const id = msg.id;
  const method = msg.method;
  const params = msg.params || {};

  if (method === 'initialize') {
    const clientVer = params.protocolVersion || '2025-03-26';
    const supported = ['2024-11-05', '2025-03-26', '2025-06-18'];
    const protocolVersion = supported.includes(clientVer) ? clientVer : '2025-03-26';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
        instructions: SYSTEM_INSTRUCTIONS,
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }

  if (method === 'tools/call') {
    const toolName = params.name;
    const toolArgs = params.arguments || {};
    const result = await executeMcpToolCall(ctx, toolName, toolArgs);
    return { jsonrpc: '2.0', id, result };
  }

  if (method === 'prompts/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        prompts: [
          {
            name: 'start_muse_hunter',
            description: 'Kích hoạt Muse AI tự rút nhiệm vụ từ hàng đợi Shopee Singapore và điều khiển Chrome + Extension đi cào link sản phẩm.',
          },
        ],
      },
    };
  }

  if (method === 'prompts/get') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        description: 'Playbook săn link sản phẩm Shopee Singapore cho Muse AI',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: SYSTEM_INSTRUCTIONS + '\n\nHãy gọi ngay công cụ muse_get_next_task và bắt đầu làm việc tự động cho tới khi hoàn thành nhiệm vụ!',
            },
          },
        ],
      },
    };
  }

  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: [] } };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}
