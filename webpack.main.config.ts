import type { Configuration } from 'webpack';

import { rules } from './webpack.rules';

const mainConfig: Configuration = {
  entry: {
    index: './src/main-entry.ts',
    conversionWorker: './src/conversion-worker.ts',
  },
  module: {
    rules,
  },
  resolve: {
    extensions: ['.js', '.ts', '.json'],
  },
  output: {
    filename: '[name].js',
  },
  devtool: 'source-map',
};

export default mainConfig;
