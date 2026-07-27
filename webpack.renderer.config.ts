import type { Configuration } from 'webpack';

import { rules } from './webpack.rules';

const rendererConfig: Configuration = {
  module: {
    rules,
  },
  resolve: {
    extensions: ['.js', '.ts', '.json'],
  },
  devtool: 'source-map',
};

export default rendererConfig;
