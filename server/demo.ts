import type { Question } from './model.ts';

export const demoTopics = [
  { id: 'java', parent: null, title: 'Java 后端', description: '从框架、数据和算法三个方向查漏补缺。', x: 300, y: 12 },
  { id: 'spring', parent: 'java', title: 'Spring Boot', description: '框架原理、自动配置和应用测试。', x: 42, y: 208 },
  { id: 'database', parent: 'java', title: '数据库', description: '事务、索引与 SQL 查询。', x: 300, y: 208 },
  { id: 'algorithm', parent: 'java', title: '算法', description: '常见数据结构、复杂度与解题策略。', x: 558, y: 208 },
  { id: 'autoconfig', parent: 'spring', title: '自动配置', description: '条件装配与默认配置的生效方式。', x: -27, y: 404 },
  { id: 'configuration', parent: 'spring', title: '配置管理', description: '属性绑定与不同环境的配置。', x: 203, y: 404 },
];

const choice = (prompt: string, options: string[], answer: string, explanation: string): Question =>
  ({ kind: 'choice', prompt, options, answer, accepted: [], rubric: [], explanation });

const autoConfigImports = choice('Spring Boot 3 会从哪个文件读取自动配置候选类？',
  ['META-INF/spring.factories', 'META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports',
    'META-INF/services/AutoConfiguration', 'application.yml'],
  'META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports', '每行填写一个自动配置类的完整类名。');
const activeProfile = choice('在 Spring Boot 中，要显式启用 dev 和 test 两个 Profile，应设置哪个配置键？',
  ['spring.profiles.default', 'spring.config.activate.on-profile', 'spring.profiles.active', 'spring.profiles.group'],
  'spring.profiles.active', '例如 spring.profiles.active=dev,test。spring.config.activate.on-profile 用于按已启用的 Profile 匹配配置文档。');
const coveringIndex = choice('某条查询所需的列全部能从索引中取得。这种索引通常叫什么？',
  ['唯一索引', '覆盖索引', '前缀索引', '全文索引'], '覆盖索引', '覆盖索引能让查询避免额外读表。');
const bfsQueue = choice('广度优先搜索通常用什么结构保存待访问节点？',
  ['栈', '最小堆', '队列', '并查集'], '队列', '队列先入先出。');
const visitedSet = choice('在有环图上做广度优先搜索时，怎样避免同一节点重复入队？',
  ['出队时标记，但入队前不检查', '每次扩展时清空已访问集合', '按节点编号决定是否入队', '入队时标记，遇到已访问节点时跳过'],
  '入队时标记，遇到已访问节点时跳过', '在入队时标记，可防止一个节点通过多个邻居重复进入队列。');

export const demoChoiceUpgrades = [
  { oldPrompt: 'Spring Boot 3 自动配置候选类可在 META-INF/spring/____ 文件中列出。', question: autoConfigImports },
  { oldPrompt: '用于切换当前环境配置组合的标准属性名是 ____。', question: activeProfile },
  { oldPrompt: '查询所需列全部可从某个索引获得时，通常称该索引为 ____ 索引。', question: coveringIndex },
  { oldPrompt: '广度优先搜索通常用 ____ 来按发现顺序保存待访问节点。', question: bfsQueue },
  { oldPrompt: '为什么用 visited 集合可以避免图遍历在有环图中反复访问同一节点？', question: visitedSet },
];

export const demoQuestions: Record<string, Question[]> = {
  autoconfig: [
    choice('已有一个用户自定义 Bean。哪个条件注解可让默认 Bean 只在缺少该类型时生效？',
      ['@ConditionalOnClass', '@ConditionalOnMissingBean', '@Primary', '@DependsOn'],
      '@ConditionalOnMissingBean', '自动配置可以用该条件为用户配置保留覆盖空间。'),
    autoConfigImports,
  ],
  configuration: [
    choice('需要把一组有公共前缀的配置映射到类型安全对象。哪种方式最适合？',
      ['@Transactional', '@ConfigurationProperties', '@Qualifier', '@RequestMapping'],
      '@ConfigurationProperties', '配置属性绑定支持分组、类型转换和校验。'),
    activeProfile,
  ],
  database: [
    choice('以下哪种现象指事务读取了另一个尚未提交事务写入的值？',
      ['幻读', '不可重复读', '脏读', '回表'], '脏读', '值尚未提交，后续写事务可能回滚。'),
    coveringIndex,
    choice('查询要求只返回至少有一个关联行的主表记录。哪一项最直接？',
      ['无条件 CROSS JOIN', '仅使用 ORDER BY', '使用 EXISTS 子查询', '使用 OFFSET'],
      '使用 EXISTS 子查询', 'EXISTS 表达是否存在满足条件的关联行。'),
  ],
  algorithm: [
    choice('对有序数组执行二分查找，最坏情况下的时间复杂度是多少？',
      ['O(n²)', 'O(n)', 'O(1)', 'O(log n)'], 'O(log n)', '每轮将候选区间缩小到约一半。'),
    bfsQueue,
    choice('维护一组彼此不相交的集合，并频繁合并集合、判断元素是否连通，适合用什么结构？',
      ['栈', '并查集', '二叉搜索树', '环形队列'], '并查集', '并查集支持查找代表元素并合并集合。'),
    visitedSet,
  ],
};
