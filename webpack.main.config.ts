import type { Configuration } from 'webpack';

import { rules } from './webpack.rules';

const mainConfig: Configuration = {
  entry: {
    index: './src/main.ts',
    conversionWorker: './src/conversion-worker.ts',
  },
  module: {
    rules,
  },
  resolve: {
    extensions: ['.js', '.ts', '.json'],
  },
  output: {
    filename: '[name].cjs',
  },
  devtool: 'source-map',
};

export default mainConfig;
