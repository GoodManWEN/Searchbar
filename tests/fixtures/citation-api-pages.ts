export const CITATION_API_FIXTURE = {
  page1: {
    code: 200,
    message: 'success',
    data: {
      total: 4,
      pageIndex: 1,
      pageSize: 3,
      data: [
        {
          index: 1,
          product: 'CJFD',
          resource: 'JOURNAL',
          authors: [{ name: '张三' }, { name: '李四' }],
          source: { title: '计算机学报' },
          metadata: [
            { name: 'TI', value: '面向大模型的检索增强生成综述' },
            { name: 'LY', value: '计算机学报' },
            { name: 'YE', value: '2023' },
            { name: 'PD', value: '2023-06-15' },
            { name: 'FLAG', value: 'J' },
            { name: 'FN', value: 'JSJX202306001' },
            { name: 'CF', value: '58' },
          ],
          relations: [
            { scope: 'FULLTEXT', url: 'https://kns.cnki.net/download/xxx' },
            {
              scope: 'ZKABSTRACT',
              url: 'https://kns.cnki.net/kcms2/article/abstract?filename=JSJX202306001&uniplatform=NZKPT',
            },
          ],
        },
        {
          index: 2,
          product: 'CMFD',
          resource: 'THESIS',
          metadata: [
            { name: 'TI', value: '引文网络与知识发现：方法及应用' },
            { name: 'AU', value: '王五；赵六' },
            { name: 'LY', value: '北京大学' },
            { name: 'YE', value: '2022' },
            { name: 'TB', value: 'CMFD' },
            { name: 'FN', value: '1022008899.nh' },
          ],
          metrics: { CTC: '19' },
        },
        {
          index: 3,
          product: 'WWJD',
          source: { title: 'Attention Is All You Need' },
          metadata: [
            { name: 'AU', value: 'Vaswani A;Shazeer N' },
            { name: 'YE', value: '2017' },
            { name: 'FN', value: 'WWJD20170001' },
          ],
        },
      ],
    },
  },
  page2: {
    code: 200,
    message: 'success',
    data: {
      total: 4,
      pageIndex: 2,
      pageSize: 3,
      data: [
        {
          index: 2,
          product: 'CMFD',
          resource: 'THESIS',
          authors: [{ name: '王五' }, { name: '赵六' }],
          metadata: [
            { name: 'TI', value: '引文网络与知识发现: 方法及应用' },
            { name: 'LY', value: '北京大学' },
            { name: 'YE', value: '2022' },
            { name: 'FN', value: '1022008899.nh' },
          ],
          relations: [
            {
              scope: 'ZKABSTRACT',
              url: '//kns.cnki.net/kcms2/article/abstract?filename=1022008899.nh',
            },
          ],
        },
        {
          index: 4,
          product: 'CJFD',
          resource: 'JOURNAL',
          authors: [{ name: '钱七' }],
          metadata: [
            { name: 'TI', value: '面向大模型的检索增强生成综述' },
            { name: 'LY', value: '软件学报' },
            { name: 'YE', value: '2024' },
            { name: 'FLAG', value: 'J' },
            { name: 'FN', value: 'RJXB202401009' },
          ],
        },
      ],
    },
  },
  metrics: {
    code: 200,
    data: [
      { fn: 'WWJD20170001', metrics: { CTC: '99999' } },
      { fn: 'RJXB202401009', CTC: '12' },
    ],
  },
};
