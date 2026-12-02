FROM node:22
WORKDIR /usr/src/app
COPY package.json package-lock.json ./

# Copy the root config and *.js files (babel and app config, postinstall)
COPY *.js ./
COPY .babelrc.js ./

# Copy the needed src files
COPY src ./src

# Install node modules exactly as locked, then compile src/ into lib/
RUN npm ci
RUN npm run build
#EXPOSE 80
# For Local Docker with more space and debuging options
#CMD ["node","--trace-warnings","--expose-gc","--max_old_space_size=4096","./src/app.js"]
#CMD ["node","--max_old_space_size=1024","./src/app.js"]
CMD ["npm","start"]
